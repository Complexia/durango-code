// Usage view data: token usage read from the agents' own session logs on this
// machine, priced at API list prices (usage-pricing.js).
//
// Sources (each records every API call with its token breakdown):
//   claude      — $CLAUDE_CONFIG_DIR/projects/<project>/<session>.jsonl, one
//                 assistant line per content block carrying message.usage
//                 (cache writes split 5m/1h, usage.speed "fast"). Subagents
//                 write <session>/subagents/agent-<id>.jsonl. Forked sessions
//                 copy their history, so calls are deduplicated by message id +
//                 request id.
//   codex       — $CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl. Current
//                 versions write token_usage_record per response (keyed by
//                 response_id); older ones only cumulative token_count events,
//                 counted as deltas. token_count also carries the plan's rate
//                 limits, which the Usage view shows as a fallback.
//   antigravity — $ANTIGRAVITY_CLI_HOME/brain/<session>/.system_generated/logs/
//                 transcript.jsonl (default ~/.gemini/antigravity-cli/brain).
//                 Each PLANNER_RESPONSE step records model, input_tokens
//                 (uncached), cache_read_tokens and output_tokens.
//   grok        — ~/.grok/sessions/<cwd>/<session>/usage.json, per turn and
//                 model, with Grok Build's own cost estimate (costUsdTicks,
//                 1e-10 USD).
//
// Parsing is incremental: logs are append-only, so each file's records and
// parser state are cached (userData/usage-cache.json) with the byte offset
// read so far, and a later scan reads only what was appended.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { priceUsage } from './usage-pricing.js';

const CACHE_VERSION = 2;
const CHUNK_BYTES = 4 * 1024 * 1024;
const RESCAN_AFTER_MS = 20_000;

export const usageLogRoots = (env = process.env, home = os.homedir()) => {
  const grokHome = path.resolve(env.GROK_HOME || path.join(home, '.grok'));
  return {
    claude: path.join(path.resolve(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')), 'projects'),
    codex: [
      path.join(path.resolve(env.CODEX_HOME || path.join(home, '.codex')), 'sessions'),
      path.join(path.resolve(env.CODEX_HOME || path.join(home, '.codex')), 'archived_sessions'),
    ],
    antigravity: path.join(path.resolve(env.ANTIGRAVITY_CLI_HOME || path.join(home, '.gemini', 'antigravity-cli')), 'brain'),
    grok: [
      path.join(grokHome, 'agent-host', 'sessions'),
      path.join(grokHome, 'sessions'),
    ],
  };
};

// Record layout (arrays keep the cache small):
//   [timeMs, model, input, cacheRead, cacheWrite5m, cacheWrite1h, output,
//    reasoning, flags, key, ownCost, promptTokens]
// input is uncached input; output includes reasoning. flags: 1 = fast
// (Claude fast mode / Codex priority tier), 2 = subagent call (Claude
// sidechain). ownCost is the agent's own cost estimate when it logs one.
const R = { t: 0, model: 1, input: 2, cacheRead: 3, cw5: 4, cw1h: 5, output: 6, reasoning: 7, flags: 8, key: 9, cost: 10, prompt: 11 };
const FLAG_FAST = 1;
const FLAG_SIDECHAIN = 2;

const count = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.round(Number(value)) : 0);

// --- claude -------------------------------------------------------------------

export const parseClaudeLine = (line, file) => {
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  if (!file.meta.cwd && typeof entry?.cwd === 'string') file.meta.cwd = entry.cwd;
  if (!file.meta.entrypoint && typeof entry?.entrypoint === 'string') file.meta.entrypoint = entry.entrypoint;
  if (entry?.type !== 'assistant') return;
  const message = entry.message;
  const usage = message?.usage;
  if (!usage || typeof usage !== 'object') return;
  const model = typeof message.model === 'string' ? message.model : '';
  if (!model || model === '<synthetic>') return;
  const time = Date.parse(entry.timestamp);
  if (!Number.isFinite(time)) return;
  const cacheWrite = count(usage.cache_creation_input_tokens);
  const cacheWrite1h = Math.min(cacheWrite, count(usage.cache_creation?.ephemeral_1h_input_tokens));
  const input = count(usage.input_tokens);
  const cacheRead = count(usage.cache_read_input_tokens);
  const key = `${message.id ?? entry.uuid}:${entry.requestId ?? ''}`;
  const record = [
    time,
    model,
    input,
    cacheRead,
    cacheWrite - cacheWrite1h,
    cacheWrite1h,
    count(usage.output_tokens),
    count(usage.output_tokens_details?.thinking_tokens),
    (usage.speed === 'fast' ? FLAG_FAST : 0) | (entry.isSidechain ? FLAG_SIDECHAIN : 0),
    key,
    null,
    input + cacheRead + cacheWrite,
  ];
  // One API call is logged once per content block; the last line has the
  // final output count.
  const index = file.state.keys?.[key];
  if (index !== undefined) file.records[index] = record;
  else {
    file.state.keys ??= {};
    file.state.keys[key] = file.records.length;
    file.records.push(record);
  }
};

// --- codex --------------------------------------------------------------------

const codexTokens = (usage) => {
  const input = count(usage?.input_tokens);
  const cached = Math.min(input, count(usage?.cached_input_tokens));
  const cacheWrite = Math.min(input - cached, count(usage?.cache_write_input_tokens));
  return { input: input - cached - cacheWrite, cached, cacheWrite, prompt: input, output: count(usage?.output_tokens), reasoning: count(usage?.reasoning_output_tokens) };
};

export const parseCodexLine = (line, file) => {
  const kind = line.slice(0, 160);
  const relevant =
    kind.includes('"session_meta"') ||
    kind.includes('"turn_context"') ||
    kind.includes('"token_usage_record"') ||
    line.includes('"token_count"') ||
    (kind.includes('"event_msg"') && line.includes('"service_tier"'));
  if (!relevant) return;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  const payload = entry?.payload ?? {};
  const time = Date.parse(entry.timestamp);
  const state = file.state;
  if (entry.type === 'session_meta') {
    if (!file.meta.sessionId && typeof payload.id === 'string') file.meta.sessionId = payload.id;
    if (!file.meta.cwd && typeof payload.cwd === 'string') file.meta.cwd = payload.cwd;
    if (!file.meta.originator && typeof payload.originator === 'string') file.meta.originator = payload.originator;
    if (payload.thread_source === 'subagent' || (payload.source && typeof payload.source === 'object' && payload.source.subagent)) {
      file.meta.subagent = true;
    }
    return;
  }
  if (entry.type === 'turn_context') {
    if (typeof payload.model === 'string') state.model = payload.model;
    if (typeof payload.service_tier === 'string') state.tier = payload.service_tier;
    return;
  }
  if (entry.type === 'event_msg' && payload.type !== 'token_count') {
    const settings = payload.thread_settings ?? payload;
    if (typeof settings?.model === 'string') state.model = settings.model;
    if (typeof settings?.service_tier === 'string') state.tier = settings.service_tier;
    return;
  }
  const fast = state.tier === 'priority' || state.tier === 'fast' ? FLAG_FAST : 0;
  if (entry.type === 'token_usage_record') {
    if (!Number.isFinite(time)) return;
    if (!state.records) {
      // This version logs every response: drop the token_count deltas.
      state.records = true;
      file.records = file.records.filter((record) => record[R.key] !== null && !String(record[R.key]).startsWith('delta:'));
    }
    const tokens = codexTokens(payload.usage);
    file.records.push([
      time,
      state.model || 'unknown',
      tokens.input,
      tokens.cached,
      tokens.cacheWrite,
      0,
      tokens.output,
      tokens.reasoning,
      fast,
      `resp:${payload.response_id ?? `${file.meta.sessionId}:${time}`}`,
      null,
      tokens.prompt,
    ]);
    return;
  }
  if (payload.type !== 'token_count') return;
  if (payload.rate_limits && Number.isFinite(time)) state.rateLimits = { at: time, value: payload.rate_limits };
  if (state.records) return;
  const total = payload.info?.total_token_usage;
  if (!total || !Number.isFinite(time)) return;
  const previous = state.total ?? null;
  const fields = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens'];
  const reset = previous && fields.some((field) => count(total[field]) < count(previous[field]));
  const delta = {};
  for (const field of fields) delta[field] = count(total[field]) - (previous && !reset ? count(previous[field]) : 0);
  state.total = Object.fromEntries(fields.map((field) => [field, count(total[field])]));
  if (delta.input_tokens + delta.output_tokens <= 0) return;
  const tokens = codexTokens(delta);
  file.records.push([time, state.model || 'unknown', tokens.input, tokens.cached, tokens.cacheWrite, 0, tokens.output, tokens.reasoning, fast, `delta:${file.records.length}`, null, 0]);
};

// --- antigravity --------------------------------------------------------------

export const parseAntigravityLine = (line, file) => {
  if (!line.includes('"PLANNER_RESPONSE"')) return;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  if (entry?.type !== 'PLANNER_RESPONSE') return;
  const time = Date.parse(entry.created_at);
  if (!Number.isFinite(time)) return;
  const input = count(entry.input_tokens);
  const cacheRead = count(entry.cache_read_tokens);
  const cacheWrite = count(entry.cache_creation_tokens ?? entry.cache_write_tokens);
  const output = count(entry.output_tokens);
  const reasoning = count(entry.thought_tokens ?? entry.reasoning_tokens);
  if (input + cacheRead + cacheWrite + output <= 0) return;
  const model = typeof entry.model === 'string' && entry.model ? entry.model : 'antigravity';
  const step = entry.step_index ?? file.records.length;
  file.records.push([
    time,
    model,
    input,
    cacheRead,
    cacheWrite,
    0,
    output,
    reasoning,
    0,
    `agy:${file.sessionId}:${step}`,
    null,
    input + cacheRead + cacheWrite,
  ]);
};

let sqliteModule;
const statWithCode = async (targetPath) => {
  try {
    return { stat: await fs.stat(targetPath), code: null };
  } catch (error) {
    return { stat: null, code: error?.code ?? 'UNKNOWN' };
  }
};
const statOrNull = async (targetPath) => (await statWithCode(targetPath)).stat;
const isNotFoundCode = (code) => code === 'ENOENT' || code === 'ENOTDIR';

const readAntigravitySummaries = async (brainRoot, agyCache = null, scanStats = null) => {
  const summaries = new Map();
  if (!brainRoot) return summaries;
  const dbPath = path.join(path.dirname(brainRoot), 'conversation_summaries.db');
  const dbStat = await statOrNull(dbPath);
  if (!dbStat || !dbStat.isFile()) {
    if (agyCache && agyCache.summariesSig) {
      agyCache.summariesSig = null;
      agyCache.summaries = {};
      agyCache.dirty = true;
    }
    return summaries;
  }
  const walStat = await statOrNull(`${dbPath}-wal`);
  const sig = {
    dbMtimeMs: dbStat.mtimeMs,
    dbSize: dbStat.size,
    walMtimeMs: walStat?.isFile() ? walStat.mtimeMs : 0,
    walSize: walStat?.isFile() ? walStat.size : 0,
  };
  if (
    agyCache?.summariesSig &&
    agyCache.summaries &&
    agyCache.summariesSig.dbMtimeMs === sig.dbMtimeMs &&
    agyCache.summariesSig.dbSize === sig.dbSize &&
    agyCache.summariesSig.walMtimeMs === sig.walMtimeMs &&
    agyCache.summariesSig.walSize === sig.walSize
  ) {
    for (const [id, info] of Object.entries(agyCache.summaries)) {
      if (info && typeof info === 'object') {
        summaries.set(id, {
          cwd: typeof info.cwd === 'string' ? info.cwd : null,
          parentSessionId: typeof info.parentSessionId === 'string' ? info.parentSessionId : null,
        });
      }
    }
    if (scanStats) scanStats.antigravitySummariesCacheHit = true;
    return summaries;
  }
  if (sqliteModule === undefined) {
    try {
      sqliteModule = await import('node:sqlite');
    } catch {
      sqliteModule = null;
    }
  }
  if (!sqliteModule) return summaries;
  let db = null;
  try {
    await yieldToEventLoop();
    db = new sqliteModule.DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON');
    db.exec('PRAGMA busy_timeout = 25');
    const rows = db
      .prepare('SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries')
      .all();
    for (const row of rows) {
      if (typeof row?.conversation_id !== 'string' || !row.conversation_id) continue;
      let cwd = null;
      if (typeof row.workspace_uris === 'string' && row.workspace_uris) {
        try {
          const uris = JSON.parse(row.workspace_uris);
          const first = Array.isArray(uris) ? uris.find((uri) => typeof uri === 'string' && uri.startsWith('file://')) : null;
          if (first) cwd = fileURLToPath(first);
        } catch {}
      }
      const parentSessionId =
        typeof row.parent_conversation_id === 'string' && row.parent_conversation_id ? row.parent_conversation_id : null;
      summaries.set(row.conversation_id, { cwd, parentSessionId });
    }
    if (agyCache) {
      agyCache.summariesSig = sig;
      agyCache.summaries = Object.fromEntries(summaries);
      agyCache.dirty = true;
    }
  } catch {
    // Summaries DB is optional; transcript files still count without it.
  } finally {
    try {
      db?.close();
    } catch {}
  }
  await yieldToEventLoop();
  return summaries;
};

// --- grok ---------------------------------------------------------------------

export const parseGrokUsage = (text, file) => {
  let usage;
  try {
    usage = JSON.parse(text);
  } catch {
    return;
  }
  file.records = [];
  file.meta.sessionId = typeof usage?.sessionId === 'string' ? usage.sessionId : file.meta.sessionId;
  for (const turn of Array.isArray(usage?.turns) ? usage.turns : []) {
    const time = Date.parse(turn?.endedAt);
    if (!Number.isFinite(time)) continue;
    const byModel = turn.modelUsage && typeof turn.modelUsage === 'object' ? Object.entries(turn.modelUsage) : [[turn.primaryModelId, turn]];
    for (const [model, part] of byModel) {
      const input = count(part?.inputTokens);
      const cached = Math.min(input, count(part?.cachedReadTokens));
      const cacheWrite = Math.min(input - cached, count(part?.cacheCreationTokens));
      const ticks = Number(part?.costUsdTicks);
      file.records.push([
        time,
        String(model || 'grok'),
        input - cached - cacheWrite,
        cached,
        cacheWrite,
        0,
        count(part?.outputTokens),
        count(part?.reasoningTokens),
        0,
        `grok:${file.meta.sessionId}:${turn.turnNumber}:${model}`,
        Number.isFinite(ticks) && ticks >= 0 ? ticks / 1e10 : null,
        0,
      ]);
    }
  }
};

// --- file discovery -----------------------------------------------------------

const listJsonl = async (root, depth) => {
  const out = [];
  const walk = async (dir, level) => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (level < depth) await walk(full, level + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
    }
  };
  await walk(root, 0);
  return out;
};

const emptyAntigravityCache = () => ({
  summariesSig: null,
  summaries: {},
  sessions: {},
  dirty: false,
});

const sanitizeAntigravityCache = (raw) => {
  const cache = emptyAntigravityCache();
  if (!raw || typeof raw !== 'object') return cache;
  if (
    raw.summariesSig &&
    typeof raw.summariesSig === 'object' &&
    Number.isFinite(raw.summariesSig.dbMtimeMs) &&
    Number.isFinite(raw.summariesSig.dbSize) &&
    Number.isFinite(raw.summariesSig.walMtimeMs) &&
    Number.isFinite(raw.summariesSig.walSize) &&
    raw.summaries &&
    typeof raw.summaries === 'object'
  ) {
    cache.summariesSig = {
      dbMtimeMs: raw.summariesSig.dbMtimeMs,
      dbSize: raw.summariesSig.dbSize,
      walMtimeMs: raw.summariesSig.walMtimeMs,
      walSize: raw.summariesSig.walSize,
    };
    cache.summaries = {};
    for (const [id, info] of Object.entries(raw.summaries)) {
      if (info && typeof info === 'object') {
        cache.summaries[id] = {
          cwd: typeof info.cwd === 'string' ? info.cwd : null,
          parentSessionId: typeof info.parentSessionId === 'string' ? info.parentSessionId : null,
        };
      }
    }
  }
  if (raw.sessions && typeof raw.sessions === 'object') {
    for (const [sessionId, info] of Object.entries(raw.sessions)) {
      if (!info || typeof info !== 'object') continue;
      cache.sessions[sessionId] = {
        sysGenMtimeMs: Number.isFinite(info.sysGenMtimeMs) ? info.sysGenMtimeMs : null,
        hasSubagentsDir: Boolean(info.hasSubagentsDir),
        subagentsMtimeMs: Number.isFinite(info.subagentsMtimeMs) ? info.subagentsMtimeMs : null,
        subagentChildIds: Array.isArray(info.subagentChildIds)
          ? info.subagentChildIds.filter((id) => typeof id === 'string' && id)
          : [],
        hasLogsDir: Boolean(info.hasLogsDir),
        logsMtimeMs: Number.isFinite(info.logsMtimeMs) ? info.logsMtimeMs : null,
        hasTranscript: Boolean(info.hasTranscript),
      };
    }
  }
  return cache;
};

const serializeAntigravityCache = (cache) => ({
  summariesSig: cache.summariesSig,
  summaries: cache.summaries,
  sessions: cache.sessions,
});

const isNonNegativeFinite = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

const isValidRecordTuple = (record) =>
  Array.isArray(record) &&
  record.length >= 12 &&
  typeof record[R.t] === 'number' &&
  Number.isFinite(record[R.t]) &&
  typeof record[R.model] === 'string' &&
  isNonNegativeFinite(record[R.input]) &&
  isNonNegativeFinite(record[R.cacheRead]) &&
  isNonNegativeFinite(record[R.cw5]) &&
  isNonNegativeFinite(record[R.cw1h]) &&
  isNonNegativeFinite(record[R.output]) &&
  isNonNegativeFinite(record[R.reasoning]) &&
  isNonNegativeFinite(record[R.flags]) &&
  (record[R.key] === null || typeof record[R.key] === 'string') &&
  (record[R.cost] === null || isNonNegativeFinite(record[R.cost])) &&
  (record[R.prompt] === undefined || record[R.prompt] === null || isNonNegativeFinite(record[R.prompt]));

const isValidCachedFileEntry = (entry) =>
  Boolean(
    entry &&
      typeof entry === 'object' &&
      typeof entry.provider === 'string' &&
      typeof entry.sessionId === 'string' &&
      (entry.parentSessionId === undefined || entry.parentSessionId === null || typeof entry.parentSessionId === 'string') &&
      isNonNegativeFinite(entry.size) &&
      isNonNegativeFinite(entry.mtimeMs) &&
      isNonNegativeFinite(entry.offset) &&
      entry.offset <= entry.size &&
      Array.isArray(entry.records) &&
      entry.records.every(isValidRecordTuple)
  );

export const discoverUsageFiles = async (roots = usageLogRoots(), { antigravityCache = null, scanStats = null } = {}) => {
  const files = [];
  for (const file of await listJsonl(roots.claude, 3)) {
    const relative = path.relative(roots.claude, file).split(path.sep);
    // <project>/<session>.jsonl or <project>/<session>/subagents/agent-<id>.jsonl
    if (relative.length === 2) {
      files.push({ path: file, provider: 'claude', sessionId: path.basename(file, '.jsonl') });
    } else if (relative.length === 4 && relative[2] === 'subagents') {
      files.push({
        path: file,
        provider: 'claude',
        sessionId: path.basename(file, '.jsonl').replace(/^agent-/, ''),
        parentSessionId: relative[1],
      });
    }
  }
  for (const root of roots.codex) {
    for (const file of await listJsonl(root, 4)) {
      if (!path.basename(file).startsWith('rollout-')) continue;
      const id = path.basename(file, '.jsonl').match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)?.[1];
      files.push({ path: file, provider: 'codex', sessionId: id ?? path.basename(file, '.jsonl') });
    }
  }
  if (roots.antigravity) {
    let sessions = [];
    try {
      sessions = await fs.readdir(roots.antigravity, { withFileTypes: true });
    } catch {
      sessions = [];
    }
    const summaries = sessions.length
      ? await readAntigravitySummaries(roots.antigravity, antigravityCache, scanStats)
      : new Map();
    const parentByChild = new Map();
    for (const [id, info] of summaries) {
      if (info.parentSessionId) parentByChild.set(id, info.parentSessionId);
    }

    const sessionDirs = sessions.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    const presentSessionIds = new Set(sessionDirs);
    if (antigravityCache?.sessions) {
      for (const cachedId of Object.keys(antigravityCache.sessions)) {
        if (!presentSessionIds.has(cachedId)) {
          delete antigravityCache.sessions[cachedId];
          antigravityCache.dirty = true;
        }
      }
    }

    // Single pass per session dir: inspect `.system_generated`, `subagents/`,
    // and `logs/transcript.jsonl` using per-directory mtime caching (checking
    // `subagents/` directly so adding subagents never misses an unchanged
    // parent mtime) and pass transcript stat forward so `scanFile` avoids a
    // second `stat()` syscall.
    const transcripts = [];
    for (const sessionId of sessionDirs) {
      const cached = antigravityCache?.sessions?.[sessionId] ?? null;
      const sysGenDir = path.join(roots.antigravity, sessionId, '.system_generated');
      const sysGenResult = await statWithCode(sysGenDir);
      const sysGenStat = sysGenResult.stat;
      if (!sysGenStat?.isDirectory()) {
        // Only negative-cache confirmed ENOENT/ENOTDIR (never transient I/O errors).
        if (antigravityCache && (sysGenStat || isNotFoundCode(sysGenResult.code))) {
          if (!cached || cached.sysGenMtimeMs !== null || cached.hasTranscript || cached.hasSubagentsDir) {
            antigravityCache.sessions[sessionId] = {
              sysGenMtimeMs: null,
              hasSubagentsDir: false,
              subagentsMtimeMs: null,
              subagentChildIds: [],
              hasLogsDir: false,
              logsMtimeMs: null,
              hasTranscript: false,
            };
            antigravityCache.dirty = true;
          }
        }
        continue;
      }

      const sysGenUnchanged = cached !== null && cached.sysGenMtimeMs === sysGenStat.mtimeMs;
      let hasSubagentsDir = false;
      let subagentsMtimeMs = null;
      let subagentChildIds = [];
      let allowCacheWrite = true;

      if (sysGenUnchanged && cached.hasSubagentsDir === false) {
        if (scanStats) scanStats.antigravitySubagentCacheHits += 1;
      } else {
        const subagentsDir = path.join(sysGenDir, 'subagents');
        const subResult = await statWithCode(subagentsDir);
        const subStat = subResult.stat;
        if (subStat?.isDirectory()) {
          hasSubagentsDir = true;
          subagentsMtimeMs = subStat.mtimeMs;
          if (cached?.hasSubagentsDir && cached.subagentsMtimeMs === subStat.mtimeMs) {
            subagentChildIds = cached.subagentChildIds;
            if (scanStats) scanStats.antigravitySubagentCacheHits += 1;
          } else {
            try {
              const subagents = await fs.readdir(subagentsDir);
              subagentChildIds = [];
              for (const name of subagents) {
                if (!name.endsWith('.json')) continue;
                const childId = name.slice(0, -'.json'.length);
                if (childId) subagentChildIds.push(childId);
              }
            } catch {
              allowCacheWrite = false;
              subagentChildIds = cached?.subagentChildIds ?? [];
            }
          }
        } else if (!subStat && !isNotFoundCode(subResult.code)) {
          // Transient I/O error: do not negative-cache absence of subagents/.
          allowCacheWrite = false;
        }
      }
      for (const childId of subagentChildIds) {
        if (!parentByChild.has(childId)) parentByChild.set(childId, sessionId);
      }

      let hasLogsDir = cached?.hasLogsDir ?? false;
      let logsMtimeMs = cached?.logsMtimeMs ?? null;
      let hasTranscript = false;
      const logsDir = path.join(sysGenDir, 'logs');
      const transcriptPath = path.join(logsDir, 'transcript.jsonl');

      if (sysGenUnchanged && cached.hasLogsDir === false) {
        hasLogsDir = false;
        logsMtimeMs = null;
        hasTranscript = false;
      } else if (cached && cached.hasTranscript === false && cached.logsMtimeMs !== null) {
        // Stat logsDir BEFORE checking transcript absence so a concurrent
        // transcript creation bumps logsDir mtime for the next scan.
        const logsResult = await statWithCode(logsDir);
        const logsStat = logsResult.stat;
        if (!logsStat?.isDirectory()) {
          if (logsStat || isNotFoundCode(logsResult.code)) {
            hasLogsDir = false;
            logsMtimeMs = null;
            hasTranscript = false;
          } else {
            allowCacheWrite = false;
          }
        } else if (logsStat.mtimeMs === cached.logsMtimeMs) {
          hasLogsDir = true;
          logsMtimeMs = logsStat.mtimeMs;
          hasTranscript = false;
        } else {
          hasLogsDir = true;
          logsMtimeMs = logsStat.mtimeMs;
          const transcriptResult = await statWithCode(transcriptPath);
          if (transcriptResult.stat?.isFile()) {
            hasTranscript = true;
            transcripts.push({
              path: transcriptPath,
              sessionId,
              stat: { size: transcriptResult.stat.size, mtimeMs: transcriptResult.stat.mtimeMs },
            });
          } else if (!transcriptResult.stat && !isNotFoundCode(transcriptResult.code)) {
            allowCacheWrite = false;
          }
        }
      } else {
        // Fast path when transcript is expected to exist: stat transcriptPath
        // first; if missing, stat logsDir BEFORE re-checking transcriptPath so
        // we never pair a post-creation logsDir mtime with hasTranscript=false.
        const firstTranscriptResult = await statWithCode(transcriptPath);
        if (firstTranscriptResult.stat?.isFile()) {
          hasLogsDir = true;
          hasTranscript = true;
          transcripts.push({
            path: transcriptPath,
            sessionId,
            stat: { size: firstTranscriptResult.stat.size, mtimeMs: firstTranscriptResult.stat.mtimeMs },
          });
        } else if (!firstTranscriptResult.stat && !isNotFoundCode(firstTranscriptResult.code)) {
          allowCacheWrite = false;
        } else {
          const logsResult = await statWithCode(logsDir);
          const logsStat = logsResult.stat;
          if (!logsStat?.isDirectory()) {
            if (logsStat || isNotFoundCode(logsResult.code)) {
              hasLogsDir = false;
              logsMtimeMs = null;
              hasTranscript = false;
            } else {
              allowCacheWrite = false;
            }
          } else {
            // Re-stat transcriptPath AFTER logsStat to close the creation race.
            const recheckResult = await statWithCode(transcriptPath);
            if (recheckResult.stat?.isFile()) {
              hasLogsDir = true;
              logsMtimeMs = logsStat.mtimeMs;
              hasTranscript = true;
              transcripts.push({
                path: transcriptPath,
                sessionId,
                stat: { size: recheckResult.stat.size, mtimeMs: recheckResult.stat.mtimeMs },
              });
            } else if (recheckResult.stat || isNotFoundCode(recheckResult.code)) {
              hasLogsDir = true;
              logsMtimeMs = logsStat.mtimeMs;
              hasTranscript = false;
            } else {
              allowCacheWrite = false;
            }
          }
        }
      }

      if (antigravityCache && allowCacheWrite) {
        const nextCached = {
          sysGenMtimeMs: sysGenStat.mtimeMs,
          hasSubagentsDir,
          subagentsMtimeMs,
          subagentChildIds,
          hasLogsDir,
          logsMtimeMs,
          hasTranscript,
        };
        const same =
          cached &&
          cached.sysGenMtimeMs === nextCached.sysGenMtimeMs &&
          cached.hasSubagentsDir === nextCached.hasSubagentsDir &&
          cached.subagentsMtimeMs === nextCached.subagentsMtimeMs &&
          cached.hasLogsDir === nextCached.hasLogsDir &&
          cached.logsMtimeMs === nextCached.logsMtimeMs &&
          cached.hasTranscript === nextCached.hasTranscript &&
          cached.subagentChildIds.length === nextCached.subagentChildIds.length &&
          cached.subagentChildIds.every((id, index) => id === nextCached.subagentChildIds[index]);
        if (!same) {
          antigravityCache.sessions[sessionId] = nextCached;
          antigravityCache.dirty = true;
        }
      }
    }

    for (const item of transcripts) {
      const summary = summaries.get(item.sessionId);
      files.push({
        path: item.path,
        provider: 'antigravity',
        sessionId: item.sessionId,
        parentSessionId: parentByChild.get(item.sessionId) ?? null,
        cwd: summary?.cwd ?? null,
        stat: item.stat,
      });
    }
  }
  const grokRoots = Array.isArray(roots.grok) ? roots.grok : roots.grok ? [roots.grok] : [];
  const seenGrokSessions = new Set();
  for (const grokRoot of grokRoots) {
    let entries = [];
    try {
      entries = await fs.readdir(grokRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    const isAgentHostRoot = path.basename(path.dirname(path.resolve(grokRoot))) === 'agent-host';
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const entryDir = path.join(grokRoot, entry.name);
      // Grok 2.0 unified (`agent-host/sessions/<sessionId>/usage.json`)
      const directUsagePath = path.join(entryDir, 'usage.json');
      const hasDirectUsage = await fs
        .stat(directUsagePath)
        .then((stat) => stat.isFile())
        .catch(() => false);
      if (hasDirectUsage) {
        if (seenGrokSessions.has(entry.name)) continue;
        seenGrokSessions.add(entry.name);
        let cwd = null;
        try {
          const meta = JSON.parse(await fs.readFile(path.join(entryDir, 'meta.json'), 'utf8'));
          if (Array.isArray(meta?.workspacePaths) && typeof meta.workspacePaths[0] === 'string' && meta.workspacePaths[0]) {
            cwd = meta.workspacePaths[0];
          }
        } catch {}
        files.push({
          path: directUsagePath,
          provider: 'grok',
          sessionId: entry.name,
          cwd,
        });
        continue;
      }
      if (isAgentHostRoot) continue;
      // Legacy layout (`sessions/<encoded-cwd>/<sessionId>/usage.json`)
      let sessions = [];
      try {
        sessions = await fs.readdir(entryDir, { withFileTypes: true });
      } catch {
        continue;
      }
      const decodedCwd = (() => {
        try {
          return decodeURIComponent(entry.name);
        } catch {
          return null;
        }
      })();
      for (const session of sessions) {
        if (!session.isDirectory() || seenGrokSessions.has(session.name)) continue;
        seenGrokSessions.add(session.name);
        files.push({
          path: path.join(entryDir, session.name, 'usage.json'),
          provider: 'grok',
          sessionId: session.name,
          cwd: decodedCwd,
        });
      }
    }
  }
  return files;
};

// --- incremental reading --------------------------------------------------------

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

const freshEntry = (descriptor) => ({
  provider: descriptor.provider,
  sessionId: descriptor.sessionId,
  parentSessionId: descriptor.parentSessionId ?? null,
  size: 0,
  mtimeMs: 0,
  offset: 0,
  meta: descriptor.cwd ? { cwd: descriptor.cwd } : {},
  state: {},
  records: [],
});

const readAppended = async (filePath, entry, parseLine) => {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    let carry = Buffer.alloc(0);
    let position = entry.offset;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      let data = carry.length ? Buffer.concat([carry, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      const lastNewline = data.lastIndexOf(10);
      if (lastNewline === -1) {
        carry = Buffer.from(data);
        continue;
      }
      const complete = data.subarray(0, lastNewline);
      carry = Buffer.from(data.subarray(lastNewline + 1));
      entry.offset = position - carry.length;
      const text = complete.toString('utf8');
      let start = 0;
      while (start < text.length) {
        let end = text.indexOf('\n', start);
        if (end === -1) end = text.length;
        if (end > start) parseLine(text.slice(start, end), entry);
        start = end + 1;
      }
      data = null;
      await yieldToEventLoop();
    }
  } finally {
    await handle.close();
  }
};

const rebuildKeyIndex = (entry) => {
  if (entry.provider !== 'claude') return;
  entry.state.keys = {};
  entry.records.forEach((record, index) => {
    entry.state.keys[record[R.key]] = index;
  });
};

const USAGE_STORE_IDLE_EVICT_MS = 8 * 60_000;

export const createUsageStore = ({
  cacheFile = null,
  roots = usageLogRoots(),
  onProgress = null,
  idleEvictMs = USAGE_STORE_IDLE_EVICT_MS,
} = {}) => {
  let files = new Map();
  let antigravityCache = emptyAntigravityCache();
  let loadPromise = null;
  let scanning = null;
  let lastScanAt = 0;
  let idleEvictTimer = null;
  let progress = { done: 0, total: 0, scanning: false };
  let lastStats = {
    cacheHits: 0,
    parsedFiles: 0,
    prunedFiles: 0,
    antigravitySubagentCacheHits: 0,
    antigravitySummariesCacheHit: false,
  };

  const clearIdleEvictTimer = () => {
    if (idleEvictTimer) {
      clearTimeout(idleEvictTimer);
      idleEvictTimer = null;
    }
  };

  const evict = () => {
    clearIdleEvictTimer();
    if (scanning || !cacheFile) return false;
    files = new Map();
    antigravityCache = emptyAntigravityCache();
    loadPromise = null;
    lastScanAt = 0;
    return true;
  };

  const touchIdleEvict = () => {
    clearIdleEvictTimer();
    if (!cacheFile || !Number.isFinite(idleEvictMs) || idleEvictMs <= 0) return;
    idleEvictTimer = setTimeout(() => {
      idleEvictTimer = null;
      evict();
    }, idleEvictMs);
    idleEvictTimer.unref?.();
  };

  // Deduplicate initial cache load with a single shared promise so concurrent
  // first scans always await the completed load before mutating `files`.
  const load = () => {
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      if (!cacheFile) return;
      try {
        const cached = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
        if (cached?.version !== CACHE_VERSION && cached?.version !== 1) return;
        const nextFiles = new Map();
        for (const [filePath, entry] of Object.entries(cached.files ?? {})) {
          if (!isValidCachedFileEntry(entry)) continue;
          entry.meta = entry.meta && typeof entry.meta === 'object' ? entry.meta : {};
          entry.state = entry.state && typeof entry.state === 'object' ? entry.state : {};
          rebuildKeyIndex(entry);
          nextFiles.set(filePath, entry);
        }
        files = nextFiles;
        if (cached.version === CACHE_VERSION && cached.antigravity) {
          antigravityCache = sanitizeAntigravityCache(cached.antigravity);
        }
      } catch {
        // First run, or an unreadable/corrupt cache: rescan everything.
        files = new Map();
        antigravityCache = emptyAntigravityCache();
      }
    })();
    return loadPromise;
  };

  const save = async () => {
    if (!cacheFile) return;
    const out = {};
    for (const [filePath, entry] of files) {
      const { keys, ...state } = entry.state;
      out[filePath] = { ...entry, state };
    }
    const temp = `${cacheFile}.${process.pid}.tmp`;
    try {
      await fs.mkdir(path.dirname(cacheFile), { recursive: true });
      await fs.writeFile(
        temp,
        JSON.stringify({
          version: CACHE_VERSION,
          files: out,
          antigravity: serializeAntigravityCache(antigravityCache),
        })
      );
      await fs.rename(temp, cacheFile);
      antigravityCache.dirty = false;
    } catch {
      // Unwritable cache directory: keep working in-memory and clean up temp file.
      await fs.unlink(temp).catch(() => {});
    }
  };

  const reconcileEntryMeta = (entry, descriptor) => {
    let metaChanged = false;
    if (descriptor.provider === 'antigravity') {
      const nextParent = descriptor.parentSessionId ?? null;
      if ((entry.parentSessionId ?? null) !== nextParent) {
        entry.parentSessionId = nextParent;
        metaChanged = true;
      }
      const nextCwd = descriptor.cwd ?? null;
      if ((entry.meta?.cwd ?? null) !== nextCwd) {
        entry.meta ??= {};
        if (nextCwd) entry.meta.cwd = nextCwd;
        else delete entry.meta.cwd;
        metaChanged = true;
      }
      return metaChanged;
    }
    if (descriptor.parentSessionId && !entry.parentSessionId) {
      entry.parentSessionId = descriptor.parentSessionId;
      metaChanged = true;
    }
    if (descriptor.cwd && !entry.meta?.cwd) {
      entry.meta ??= {};
      entry.meta.cwd = descriptor.cwd;
      metaChanged = true;
    }
    return metaChanged;
  };

  const scanFile = async (descriptor, scanStats) => {
    let stat = descriptor.stat ?? null;
    if (!stat) {
      try {
        stat = await fs.stat(descriptor.path);
      } catch {
        files.delete(descriptor.path);
        return false;
      }
    }
    let entry = files.get(descriptor.path);
    if (entry && entry.size === stat.size && entry.mtimeMs === stat.mtimeMs) {
      scanStats.cacheHits += 1;
      return reconcileEntryMeta(entry, descriptor);
    }
    // Rewritten (smaller or modified-in-place with same byte size, even when
    // offset lagged behind size due to a trailing partial line) and non-append
    // formats start over.
    const rewrittenOrShrunk =
      !entry ||
      stat.size < entry.size ||
      stat.size < entry.offset ||
      (stat.size === entry.size && stat.mtimeMs !== entry.mtimeMs) ||
      descriptor.provider === 'grok';
    if (rewrittenOrShrunk) {
      entry = freshEntry(descriptor);
    } else {
      reconcileEntryMeta(entry, descriptor);
    }
    scanStats.parsedFiles += 1;
    if (descriptor.provider === 'grok') {
      parseGrokUsage(await fs.readFile(descriptor.path, 'utf8'), entry);
    } else {
      const parseLine =
        descriptor.provider === 'claude'
          ? parseClaudeLine
          : descriptor.provider === 'antigravity'
            ? parseAntigravityLine
            : parseCodexLine;
      await readAppended(descriptor.path, entry, parseLine);
    }
    entry.size = stat.size;
    entry.mtimeMs = stat.mtimeMs;
    files.set(descriptor.path, entry);
    return true;
  };

  const scan = async ({ force = false } = {}) => {
    clearIdleEvictTimer();
    await load();
    if (scanning) return scanning;
    if (!force && Date.now() - lastScanAt < RESCAN_AFTER_MS) {
      touchIdleEvict();
      return false;
    }
    scanning = (async () => {
      const scanStats = {
        cacheHits: 0,
        parsedFiles: 0,
        prunedFiles: 0,
        antigravitySubagentCacheHits: 0,
        antigravitySummariesCacheHit: false,
      };
      const descriptors = await discoverUsageFiles(roots, { antigravityCache, scanStats });
      const present = new Set(descriptors.map((descriptor) => descriptor.path));
      let changed = Boolean(antigravityCache.dirty);
      for (const filePath of files.keys()) {
        if (!present.has(filePath)) {
          files.delete(filePath);
          scanStats.prunedFiles += 1;
          changed = true;
        }
      }
      progress = { done: 0, total: descriptors.length, scanning: true };
      onProgress?.(progress);
      let lastReport = Date.now();
      for (const descriptor of descriptors) {
        try {
          if (await scanFile(descriptor, scanStats)) changed = true;
        } catch {
          // An unreadable log is skipped; the rest still count.
        }
        progress.done += 1;
        if (Date.now() - lastReport > 250) {
          lastReport = Date.now();
          onProgress?.({ ...progress });
        }
      }
      progress = { done: descriptors.length, total: descriptors.length, scanning: false };
      onProgress?.(progress);
      lastStats = scanStats;
      lastScanAt = Date.now();
      if (changed) await save().catch(() => {});
      return changed;
    })();
    try {
      return await scanning;
    } finally {
      scanning = null;
      touchIdleEvict();
    }
  };

  return {
    scan,
    evict,
    isLoaded: () => loadPromise !== null,
    progress: () => ({ ...progress }),
    entries: () => {
      touchIdleEvict();
      return files;
    },
    stats: () => ({ ...lastStats }),
  };
};

// --- report -------------------------------------------------------------------

export const USAGE_PROVIDER_LABELS = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', grok: 'Grok Build' };
export const USAGE_SOURCE_LABELS = {
  thread: 'Threads',
  subagent: 'Subagents',
  bot: 'Bots',
  other: 'Not linked to a thread',
};

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export const usageRangeWindow = (range, now = Date.now()) => {
  if (range === '24h') {
    const end = Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS;
    return { start: end - 24 * HOUR_MS, end, bucketMs: HOUR_MS, bucket: 'hour' };
  }
  const days = range === '90d' ? 90 : range === '30d' ? 30 : 7;
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const end = new Date(today);
  end.setDate(end.getDate() + 1);
  const start = new Date(today);
  start.setDate(start.getDate() - (days - 1));
  return { start: start.getTime(), end: end.getTime(), bucketMs: DAY_MS, bucket: 'day' };
};

// Local-day buckets (DST-safe): the index of the day `time` falls on.
const bucketIndex = (window, time) => {
  if (window.bucket === 'hour') return Math.floor((time - window.start) / HOUR_MS);
  const day = new Date(time);
  day.setHours(0, 0, 0, 0);
  const start = new Date(window.start);
  return Math.round((day.getTime() - start.getTime()) / DAY_MS);
};

const bucketStarts = (window) => {
  const starts = [];
  if (window.bucket === 'hour') {
    for (let t = window.start; t < window.end; t += HOUR_MS) starts.push(t);
    return starts;
  }
  const cursor = new Date(window.start);
  while (cursor.getTime() < window.end) {
    starts.push(cursor.getTime());
    cursor.setDate(cursor.getDate() + 1);
  }
  return starts;
};

const isBotCwd = (cwd) => typeof cwd === 'string' && /[\\/]orion[\\/]bots[\\/]/i.test(cwd);

/**
 * Which part of Durango Code a session belongs to. `links` maps agent session
 * ids to 'thread' | 'subagent' (from the renderer's thread list).
 */
export const classifyUsageSession = (entry, links) => {
  const own = links.get(entry.sessionId);
  if (own) return own;
  if (isBotCwd(entry.meta?.cwd)) return 'bot';
  if (entry.parentSessionId) {
    const parent = links.get(entry.parentSessionId);
    if (parent) return 'subagent';
  }
  return 'other';
};

const emptyTokens = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 });
const addTokens = (into, record) => {
  into.input += record[R.input];
  into.cacheRead += record[R.cacheRead];
  into.cacheWrite += record[R.cw5] + record[R.cw1h];
  into.output += record[R.output];
  into.reasoning += record[R.reasoning];
};
const tokenTotal = (tokens) => tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;

export const latestCodexLimits = (entries) => {
  let latest = null;
  for (const entry of entries.values()) {
    const limits = entry.provider === 'codex' ? entry.state?.rateLimits : null;
    if (limits && (!latest || limits.at > latest.at)) latest = limits;
  }
  return latest;
};

/**
 * Aggregates cached records into the Usage view's report.
 * filters: { range: '24h'|'7d'|'30d'|'90d', provider: 'all'|id, source: 'all'|'durango'|kind }
 */
export const buildUsageReport = (entries, { range = '7d', provider = 'all', source = 'all', links = new Map(), now = Date.now() } = {}) => {
  const window = usageRangeWindow(range, now);
  const starts = bucketStarts(window);
  const series = starts.map((start) => ({ start, cost: {}, tokens: {} }));
  const providers = new Map();
  const models = new Map();
  const sources = new Map();
  const sessions = new Set();
  const totals = { tokens: emptyTokens(), cost: 0, savings: 0, unpricedTokens: 0, ownCostTokens: 0 };
  const costByType = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 };
  const costBySpeed = { standard: 0, fast: 0, fastPremium: 0, fastTokens: 0 };
  const unpricedModels = new Set();
  const seen = new Set();
  const availableProviders = new Set();

  // Earliest file first, so a call copied into a fork is credited to the
  // session that made it.
  const ordered = [...entries.values()]
    .filter((entry) => entry.records.length > 0)
    .sort((a, b) => a.records[0][R.t] - b.records[0][R.t]);

  for (const entry of ordered) {
    availableProviders.add(entry.provider);
    const kind = classifyUsageSession(entry, links);
    for (const record of entry.records) {
      const key = record[R.key];
      if (key && !String(key).startsWith('delta:')) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      const time = record[R.t];
      if (time < window.start || time >= window.end) continue;
      if (provider !== 'all' && entry.provider !== provider) continue;
      const recordKind = kind === 'thread' && record[R.flags] & FLAG_SIDECHAIN ? 'subagent' : kind;
      if (source === 'durango' ? recordKind === 'other' : source !== 'all' && recordKind !== source) continue;

      const tokens = {
        input: record[R.input],
        cacheRead: record[R.cacheRead],
        cacheWrite5m: record[R.cw5],
        cacheWrite1h: record[R.cw1h],
        output: record[R.output],
      };
      const fast = Boolean(record[R.flags] & FLAG_FAST);
      const priced = priceUsage(entry.provider, record[R.model], tokens, { fast, promptTokens: record[R.prompt] ?? 0 });
      const own = typeof record[R.cost] === 'number' ? record[R.cost] : null;
      let cost = 0;
      if (own !== null) {
        // The agent's own estimate wins; its split by type is unknown.
        cost = own;
        costByType.other += own;
        totals.ownCostTokens += tokens.input + tokens.cacheRead + tokens.cacheWrite5m + tokens.output;
        if (priced) totals.savings += priced.savings;
      } else if (priced) {
        cost = priced.parts.input + priced.parts.cacheRead + priced.parts.cacheWrite + priced.parts.output;
        costByType.input += priced.parts.input;
        costByType.cacheRead += priced.parts.cacheRead;
        costByType.cacheWrite += priced.parts.cacheWrite;
        costByType.output += priced.parts.output;
        totals.savings += priced.savings;
      } else {
        unpricedModels.add(record[R.model]);
        totals.unpricedTokens += tokens.input + tokens.cacheRead + tokens.cacheWrite5m + tokens.cacheWrite1h + tokens.output;
      }
      if (fast) {
        costBySpeed.fast += cost;
        costBySpeed.fastTokens += tokens.input + tokens.cacheRead + tokens.cacheWrite5m + tokens.cacheWrite1h + tokens.output;
        if (priced?.fastPriced && own === null) {
          const standard = priceUsage(entry.provider, record[R.model], tokens, { promptTokens: record[R.prompt] ?? 0 });
          if (standard) {
            const standardCost = standard.parts.input + standard.parts.cacheRead + standard.parts.cacheWrite + standard.parts.output;
            costBySpeed.fastPremium += Math.max(0, cost - standardCost);
          }
        }
      } else costBySpeed.standard += cost;

      const sessionKey = `${entry.provider}:${entry.sessionId}`;
      sessions.add(sessionKey);
      totals.cost += cost;
      addTokens(totals.tokens, record);

      const providerRow = providers.get(entry.provider) ?? { id: entry.provider, cost: 0, tokens: emptyTokens(), sessions: new Set() };
      providerRow.cost += cost;
      addTokens(providerRow.tokens, record);
      providerRow.sessions.add(sessionKey);
      providers.set(entry.provider, providerRow);

      const modelKey = `${entry.provider}:${record[R.model]}`;
      const modelRow = models.get(modelKey) ?? { provider: entry.provider, model: record[R.model], cost: 0, tokens: emptyTokens(), sessions: new Set(), priced: Boolean(priced) || own !== null };
      modelRow.cost += cost;
      addTokens(modelRow.tokens, record);
      modelRow.sessions.add(sessionKey);
      models.set(modelKey, modelRow);

      const sourceRow = sources.get(recordKind) ?? { id: recordKind, cost: 0, tokens: emptyTokens(), sessions: new Set() };
      sourceRow.cost += cost;
      addTokens(sourceRow.tokens, record);
      sourceRow.sessions.add(sessionKey);
      sources.set(recordKind, sourceRow);

      const index = bucketIndex(window, time);
      const bucket = series[index];
      if (bucket) {
        bucket.cost[entry.provider] = (bucket.cost[entry.provider] ?? 0) + cost;
        bucket.tokens[entry.provider] =
          (bucket.tokens[entry.provider] ?? 0) + record[R.input] + record[R.cacheRead] + record[R.cw5] + record[R.cw1h] + record[R.output];
      }
    }
  }

  const finishRow = (row) => ({
    ...row,
    sessions: row.sessions.size,
    totalTokens: tokenTotal(row.tokens),
    share: totals.cost > 0 ? row.cost / totals.cost : 0,
    tokenShare: tokenTotal(totals.tokens) > 0 ? tokenTotal(row.tokens) / tokenTotal(totals.tokens) : 0,
  });

  return {
    range,
    window,
    totals: { ...totals, sessions: sessions.size, totalTokens: tokenTotal(totals.tokens) },
    providers: [...providers.values()].map(finishRow).sort((a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens),
    models: [...models.values()].map(finishRow).sort((a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens),
    sources: [...sources.values()].map(finishRow).sort((a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens),
    series,
    costByType,
    costBySpeed,
    unpricedModels: [...unpricedModels].sort(),
    availableProviders: [...availableProviders].sort(),
  };
};
