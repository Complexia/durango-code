import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync, readdirSync, watch as watchFs } from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { emitAgentEvent } from './events.js';
import { appendBoundedReasoningDelta } from './reasoning-stream.js';
import { codexPlanActivity, extractActivitiesFromJsonEvent, formatToolInput, formatToolOutput, stringifySummary } from './stream-adapters.js';

// ---------------------------------------------------------------------------
// Native provider subagents. Every provider CLI can spawn subagents (claude
// Agent/Task tool, codex collaboration.spawn_agent, cursor Task tool, grok
// spawn_subagent), and each one leaves a live transcript on disk:
//   claude — <tmp>/claude-<uid>/<cwd-slug>/<session>/tasks/<task_id>.output
//            (session-transcript JSONL; announced by system:task_started)
//   codex  — ~/.codex/sessions/YYYY/MM/DD/rollout-…-<thread_id>.jsonl whose
//            session_meta.source.subagent.thread_spawn.parent_thread_id links
//            it to the parent (exec --json's collab items carry no ids)
//   cursor — ~/.cursor/projects/<cwd-slug>/agent-transcripts/<agentId>/…jsonl
//            (announced by the taskToolCall stream event)
//   grok   — ~/.grok/sessions/<encodeURIComponent(cwd)>/<child_session_id>/
//            updates.jsonl (raw session/update lines; announced by the
//            _x.ai subagent_spawned notification)
// A tracker per run tails those files and re-emits them as subagent-scoped
// turn events, so the renderer can show every subagent as a switchable live
// thread — uniformly across providers.

export const SUBAGENT_TAIL_POLL_MS = 300;
export const SUBAGENT_TAIL_WATCH_FALLBACK_MS = 2000;
export const SUBAGENT_TAIL_WATCH_DEBOUNCE_MS = 25;
export const SUBAGENT_FILE_WAIT_MS = 30000;
export const SUBAGENT_TAIL_CHUNK_BYTES = 2 * 1024 * 1024;

// Event-driven JSONL tailer with automatic slow fallback:
// 1. While waiting for `resolveFile()` to locate the transcript, polls at
//    SUBAGENT_TAIL_POLL_MS (300ms) up to SUBAGENT_FILE_WAIT_MS.
// 2. Once located, attaches `fs.watch` on the transcript file (debounced to
//    25ms for sub-30ms live updates) and backs off the interval safety net to
//    SUBAGENT_TAIL_WATCH_FALLBACK_MS (2s). If `fs.watch` fails or errors,
//    reverts seamlessly to 300ms polling.
export const createJsonlTailer = ({
  resolveFile,
  onLine,
  chunkBytes = SUBAGENT_TAIL_CHUNK_BYTES,
  watchImpl = watchFs,
}) => {
  const maxChunkBytes = Math.max(1024, Math.floor(Number(chunkBytes) || SUBAGENT_TAIL_CHUNK_BYTES));
  let stopped = false;
  let filePath = null;
  let offset = 0;
  let carry = '';
  let waitedMs = 0;
  let activePoll = null;
  let repollRequested = false;
  let watcher = null;
  let watchDebounceTimer = null;
  let timer = null;
  let timerIntervalMs = SUBAGENT_TAIL_POLL_MS;
  const decoder = new StringDecoder('utf8');

  const consumeText = (chunkText) => {
    if (!chunkText) return;
    const text = `${carry}${chunkText}`;
    const lines = text.split(/\r?\n/);
    carry = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      try {
        onLine(parsed);
      } catch {}
    }
  };

  const resetInterval = (intervalMs) => {
    if (stopped || (timer && timerIntervalMs === intervalMs)) return;
    if (timer) clearInterval(timer);
    timerIntervalMs = intervalMs;
    timer = setInterval(() => void poll(), intervalMs);
  };

  const closeWatcher = () => {
    if (watchDebounceTimer) {
      clearTimeout(watchDebounceTimer);
      watchDebounceTimer = null;
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {}
      watcher = null;
    }
  };

  const scheduleWatchedPoll = () => {
    if (stopped || watchDebounceTimer) return;
    watchDebounceTimer = setTimeout(() => {
      watchDebounceTimer = null;
      void poll();
    }, SUBAGENT_TAIL_WATCH_DEBOUNCE_MS);
    watchDebounceTimer.unref?.();
  };

  const attachWatcher = (targetPath) => {
    if (stopped || watcher || typeof watchImpl !== 'function') return;
    try {
      const w = watchImpl(targetPath, { persistent: false }, (eventType) => {
        if (stopped) return;
        if (eventType === 'rename') {
          // File rotated or replaced: close watcher and fall back to fast polling.
          closeWatcher();
          resetInterval(SUBAGENT_TAIL_POLL_MS);
        }
        scheduleWatchedPoll();
      });
      w.on?.('error', () => {
        if (watcher === w) {
          closeWatcher();
          resetInterval(SUBAGENT_TAIL_POLL_MS);
        }
      });
      watcher = w;
      resetInterval(SUBAGENT_TAIL_WATCH_FALLBACK_MS);
    } catch {
      closeWatcher();
      resetInterval(SUBAGENT_TAIL_POLL_MS);
    }
  };

  const runPoll = async () => {
    if (stopped) return;
    if (!filePath) {
      try {
        filePath = await resolveFile();
      } catch {
        filePath = null;
      }
      if (stopped) return;
      if (!filePath) {
        waitedMs += SUBAGENT_TAIL_POLL_MS;
        if (waitedMs >= SUBAGENT_FILE_WAIT_MS) stop();
        return;
      }
      attachWatcher(filePath);
    }
    let handle;
    try {
      handle = await fs.open(filePath, 'r');
    } catch {
      return;
    }
    try {
      const { size } = await handle.stat();
      if (size <= offset) return;
      const buffer = Buffer.allocUnsafe(Math.min(size - offset, maxChunkBytes));
      while (!stopped && offset < size) {
        const length = Math.min(size - offset, buffer.length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
        consumeText(decoder.write(buffer.subarray(0, bytesRead)));
      }
    } catch {
      // Transient stat/read errors (deleted/rotated file, FUSE EIO) are retried on the next tick.
    } finally {
      try {
        await handle.close();
      } catch {}
    }
  };

  const poll = () => {
    if (stopped) return Promise.resolve();
    if (activePoll) {
      repollRequested = true;
      return activePoll;
    }
    activePoll = (async () => {
      try {
        do {
          repollRequested = false;
          try {
            await runPoll();
          } catch {}
        } while (!stopped && repollRequested);
      } finally {
        activePoll = null;
      }
    })();
    return activePoll;
  };

  resetInterval(SUBAGENT_TAIL_POLL_MS);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    closeWatcher();
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
  return {
    stop,
    // One last read before stopping — awaits any in-flight poll and catches
    // lines flushed to disk just before the provider announced completion.
    finish: async () => {
      if (activePoll) await activePoll;
      await poll();
      const tail = `${carry}${decoder.end()}`.trim();
      carry = '';
      if (tail) {
        try {
          onLine(JSON.parse(tail));
        } catch {}
      }
      stop();
    },
  };
};

export const SUBAGENT_REASONING_EMIT_MS = 200;

// onMeta (optional) observes every subagent lifecycle upsert. Providers whose
// stream says nothing about their own spawns use it to mirror each subagent as
// a step on the parent run, the way claude's Task tool_use row does.
export const createSubagentTracker = ({
  providerId,
  threadId,
  getSender,
  getRunId,
  onMeta,
  emitEvent = emitAgentEvent,
}) => {
  const subagents = new Map();

  const emit = (event) => {
    const sender = getSender();
    if (!sender || sender.isDestroyed()) return;
    // Stamp the tracker provider onto every lifecycle, transcript, and
    // activity event so they all bind to the same child regardless of any
    // mid-turn thread model changes.
    emitEvent(sender, { runId: getRunId(), threadId, ...event, providerId });
  };

  const notifyMeta = (meta) => {
    try {
      onMeta?.({ ...meta });
    } catch {}
  };

  const emitMeta = (sub, patch = {}, { notify = true } = {}) => {
    Object.assign(sub.meta, patch);
    emit({ type: 'subagent', subagent: { ...sub.meta } });
    if (notify) notifyMeta(sub.meta);
  };

  const sendReasoning = (sub, status = 'running') => {
    const detailDelta = sub.pendingReasoning;
    sub.pendingReasoning = '';
    if (!detailDelta && !sub.reasoningEmitted) return;
    sub.reasoningEmitted = true;
    emit({
      type: 'subagent-activity',
      subagentId: sub.meta.id,
      activity: { key: 'reasoning', type: 'thought', title: 'Reasoning', detailDelta, status },
    });
  };

  const flushReasoning = (sub, status) => {
    if (sub.reasoningTimer) {
      clearTimeout(sub.reasoningTimer);
      sub.reasoningTimer = null;
    }
    sendReasoning(sub, status);
  };

  // The stream helpers each subagent's line handler writes through. Mirrors
  // the main-run pipeline: text chunks, throttled reasoning card, tool
  // activities resolved in place via key/updateForKey.
  const createApi = (sub) => ({
    text: (chunk) => {
      if (!chunk) return;
      emit({ type: 'subagent-chunk', subagentId: sub.meta.id, chunk });
    },
    reasoning: (delta) => {
      if (!delta) return;
      sub.pendingReasoning = appendBoundedReasoningDelta(sub.pendingReasoning, delta);
      const elapsed = Date.now() - sub.lastReasoningAt;
      if (elapsed >= SUBAGENT_REASONING_EMIT_MS) {
        sub.lastReasoningAt = Date.now();
        sendReasoning(sub);
        return;
      }
      if (sub.reasoningTimer) return;
      sub.reasoningTimer = setTimeout(() => {
        sub.reasoningTimer = null;
        sub.lastReasoningAt = Date.now();
        sendReasoning(sub);
      }, SUBAGENT_REASONING_EMIT_MS - elapsed);
    },
    activity: ({ updateForKey, ...activity }) => {
      if (updateForKey) {
        const known = sub.knownToolActivities.get(updateForKey);
        if (known) {
          // Keep what the tool returned (and its exit code) on the original
          // row — the result event is the only place they appear.
          if (activity.output) known.output = activity.output;
          if (typeof activity.exitCode === 'number') known.exitCode = activity.exitCode;
          emit({
            type: 'subagent-activity',
            subagentId: sub.meta.id,
            activity: {
              ...known,
              key: updateForKey,
              status: activity.status === 'error' || activity.type === 'error' ? 'error' : 'done',
            },
          });
          return;
        }
      }
      if (activity.key) {
        const { key, status, ...rest } = activity;
        sub.knownToolActivities.set(key, rest);
      }
      emit({ type: 'subagent-activity', subagentId: sub.meta.id, activity });
    },
    stats: (stats) => {
      sub.meta.stats = { ...sub.meta.stats, ...stats };
    },
    metadata: ({ model, reasoningEffort } = {}) => {
      const patch = {};
      if (typeof model === 'string' && model) patch.model = model;
      if (typeof reasoningEffort === 'string' && reasoningEffort) {
        patch.reasoningEffort = reasoningEffort;
      }
      if (Object.keys(patch).length > 0) {
        emitMeta(sub, patch, { notify: !sub.finished });
      }
    },
    prompt: (prompt) => {
      if (!sub.meta.prompt && prompt) {
        // The final tail can discover a prompt after the parent run has
        // already torn down. Keep the subagent transcript metadata current,
        // but do not send a late parent-step update after completion.
        emitMeta(sub, { prompt }, { notify: !sub.finished });
      }
    },
    finish: (info) => finish(sub.meta.id, info),
  });

  const start = (meta, { resolveFile, handleLine }) => {
    if (!meta?.id || subagents.has(meta.id)) return;
    const sub = {
      meta: { providerId, status: 'running', startedAt: Date.now(), ...meta },
      knownToolActivities: new Map(),
      pendingReasoning: '',
      reasoningEmitted: false,
      reasoningTimer: null,
      lastReasoningAt: 0,
      ctx: {},
      finished: false,
      finishTimer: null,
    };
    subagents.set(meta.id, sub);
    emitMeta(sub);
    const api = createApi(sub);
    sub.tailer = createJsonlTailer({
      resolveFile,
      onLine: (value) => handleLine(value, api, sub.ctx),
    });
  };

  // Provider streams can announce spawn metadata before or after the
  // filesystem watcher discovers the child transcript. The child's runtime
  // settings are authoritative, so only backfill missing values while still
  // allowing the plaintext prompt to arrive late.
  const update = (id, { prompt, model, reasoningEffort } = {}) => {
    const sub = subagents.get(id);
    if (!sub) return false;
    const patch = {};
    if (!sub.meta.prompt && typeof prompt === 'string' && prompt) patch.prompt = prompt;
    if (!sub.meta.model && typeof model === 'string' && model) patch.model = model;
    if (
      !sub.meta.reasoningEffort &&
      typeof reasoningEffort === 'string' &&
      reasoningEffort
    ) {
      patch.reasoningEffort = reasoningEffort;
    }
    if (Object.keys(patch).length > 0) {
      emitMeta(sub, patch, { notify: !sub.finished });
    }
    return true;
  };

  const finish = (id, { status = 'done', stats, summary } = {}) => {
    const sub = subagents.get(id);
    if (!sub || sub.finished) return;
    sub.finished = true;
    if (sub.finishTimer) {
      clearTimeout(sub.finishTimer);
      sub.finishTimer = null;
    }
    // Parent runs can finish while the final transcript-tail delay below is
    // still pending. Resolve the mirrored parent step synchronously, before
    // the renderer processes the parent's done event and drops its run state.
    // Keep the subagent itself running until its final transcript read so its
    // own event order remains unchanged.
    notifyMeta({
      ...sub.meta,
      status,
      completedAt: Date.now(),
      ...(stats ? { stats: { ...sub.meta.stats, ...stats } } : {}),
      ...(summary ? { summary } : {}),
    });
    void (async () => {
      // Some CLIs (cursor) flush the subagent transcript to disk only at
      // completion, so the "finished" signal can beat the file write. Give
      // the file a moment before the final read.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      try {
        await sub.tailer?.finish();
      } catch {}
      flushReasoning(sub, 'done');
      // The final read may add token stats or prompt metadata. Refresh the
      // subagent itself without re-emitting a late parent lifecycle step.
      emitMeta(
        sub,
        {
          status,
          completedAt: Date.now(),
          ...(stats ? { stats: { ...sub.meta.stats, ...stats } } : {}),
          ...(summary ? { summary } : {}),
        },
        { notify: false }
      );
    })();
  };

  // Finish after a short delay unless a richer signal (one carrying stats or
  // a summary) lands first — e.g. claude's task_updated vs task_notification.
  const finishSoon = (id, info, delayMs = 2500) => {
    const sub = subagents.get(id);
    if (!sub || sub.finished || sub.finishTimer) return;
    sub.finishTimer = setTimeout(() => {
      sub.finishTimer = null;
      finish(id, info);
    }, delayMs);
  };

  const dispose = (status = 'done') => {
    for (const [id, sub] of subagents) {
      if (!sub.finished) finish(id, { status });
    }
  };

  return {
    start,
    update,
    finish,
    finishSoon,
    has: (id) => subagents.has(id),
    ids: () => [...subagents.keys()],
    dispose,
  };
};

// --- claude: the task output file is session-transcript JSONL ---------------

export const claudeTaskOutputCandidates = (projectPath, sessionId, taskId) => {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const slug = String(projectPath).replace(/[^a-zA-Z0-9]/g, '-');
  const bases = [];
  if (uid !== null) bases.push(path.join('/tmp', `claude-${uid}`));
  bases.push(path.join(os.tmpdir(), uid !== null ? `claude-${uid}` : 'claude'));
  return [...new Set(bases)].map((base) =>
    path.join(base, slug, sessionId, 'tasks', `${taskId}.output`)
  );
};

export const handleClaudeSubagentLine = (value, api, ctx) => {
  if (!value || typeof value !== 'object') return;
  if (value.type === 'assistant' && Array.isArray(value.message?.content)) {
    for (const part of value.message.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string' && part.text) {
        api.text(ctx.textSeen ? `\n\n${part.text}` : part.text);
        ctx.textSeen = true;
      } else if (part.type === 'thinking' && typeof part.thinking === 'string' && part.thinking) {
        api.reasoning(`${part.thinking}\n\n`);
      }
    }
  }
  // tool_use blocks (assistant lines) and tool_result blocks (user lines).
  for (const activity of extractActivitiesFromJsonEvent(value)) api.activity(activity);
};

// --- cursor: agent-transcripts/<agentId>/<agentId>.jsonl --------------------

export const cursorAgentTranscriptFile = async (projectPath, agentId) => {
  const projectsDir = path.join(os.homedir(), '.cursor', 'projects');
  const slug = String(projectPath).replace(/^\//, '').replace(/\//g, '-');
  const direct = path.join(projectsDir, slug, 'agent-transcripts', agentId, `${agentId}.jsonl`);
  if (existsSync(direct)) return direct;
  // Slug rules vary across cursor versions; the agentId is globally unique,
  // so scan the project dirs for it.
  try {
    const entries = await fs.readdir(projectsDir);
    for (const entry of entries) {
      const candidate = path.join(
        projectsDir,
        entry,
        'agent-transcripts',
        agentId,
        `${agentId}.jsonl`
      );
      if (existsSync(candidate)) return candidate;
    }
  } catch {}
  return null;
};

export const handleCursorSubagentLine = (value, api, ctx) => {
  if (!value || typeof value !== 'object') return;
  if (value.type === 'turn_ended') {
    api.finish({ status: !value.status || value.status === 'success' ? 'done' : 'error' });
    return;
  }
  if (value.role === 'assistant' && Array.isArray(value.message?.content)) {
    const text = value.message.content
      .map((part) =>
        part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string'
          ? part.text
          : ''
      )
      .join('')
      // cursor redacts tool-call payloads inside transcript text blocks.
      .replace(/\n?\[REDACTED\]/g, '')
      .trim();
    if (text) {
      api.text(ctx.textSeen ? `\n\n${text}` : text);
      ctx.textSeen = true;
    }
  }
  for (const activity of extractActivitiesFromJsonEvent(value)) api.activity(activity);
};

// --- codex: subagent rollout files under ~/.codex/sessions ------------------

export const codexSessionDayDirs = () => {
  const dirs = [];
  const now = Date.now();
  for (const dayOffset of [0, 1]) {
    const day = new Date(now - dayOffset * 86400000);
    dirs.push(
      path.join(
        os.homedir(),
        '.codex',
        'sessions',
        String(day.getFullYear()),
        String(day.getMonth() + 1).padStart(2, '0'),
        String(day.getDate()).padStart(2, '0')
      )
    );
  }
  return dirs;
};

export const readFirstJsonLine = async (filePath) => {
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
  } catch {
    return null;
  }
  try {
    // A rollout's session_meta line embeds the full harness instructions and
    // can run well past any fixed small buffer — read chunks until the first
    // newline (capped so a corrupt file can't balloon memory).
    const CHUNK = 65536;
    const MAX = 4 * 1024 * 1024;
    let collected = Buffer.alloc(0);
    let offset = 0;
    while (collected.length < MAX) {
      const buffer = Buffer.alloc(CHUNK);
      const { bytesRead } = await handle.read(buffer, 0, CHUNK, offset);
      if (bytesRead <= 0) return null;
      collected = Buffer.concat([collected, buffer.subarray(0, bytesRead)]);
      const newline = collected.indexOf(0x0a);
      if (newline >= 0) return JSON.parse(collected.toString('utf8', 0, newline));
      if (bytesRead < CHUNK) return null;
      offset += bytesRead;
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
};

// codex announces nothing usable about its collaboration spawns on the exec
// --json stream: no item is emitted for spawn_agent at all, and the `wait`
// collab_tool_call items that do arrive carry an empty receiver_thread_ids and
// agents_states (verified on codex 0.145.0). So spawns are detected from the
// filesystem: a new rollout whose session_meta names a thread of this run as
// its spawn parent is a subagent of this run.
export const watchCodexSubagentSpawns = ({ parentThreadId, isTrackedThread, onSpawn }) => {
  const seen = new Set();
  // Rollouts that are subagents of *something*, but whose parent isn't known
  // to this run yet. A subagent can itself spawn subagents, and the grandchild
  // rollout may land before its parent has been matched, so unmatched spawns
  // are re-checked on later polls instead of being dropped. Concurrent runs in
  // other threads land here too and never match, so the oldest entries are
  // evicted rather than retained for the life of the run.
  const pending = new Map();
  const PENDING_LIMIT = 200;
  // Baseline every rollout that already exists before this run starts. A
  // resumed parent keeps the same thread id across turns, so a time-window
  // lookback would rediscover the previous turn's recent subagents and tail
  // their transcripts again from offset zero.
  for (const dir of codexSessionDayDirs()) {
    try {
      for (const name of readdirSync(dir)) {
        if (name.startsWith('rollout-') && name.endsWith('.jsonl')) seen.add(name);
      }
    } catch {
      // Missing day directory; the poller will pick it up if it appears.
    }
  }
  let stopped = false;
  let polling = false;

  const isOurs = (spawnParentId) =>
    spawnParentId === parentThreadId || Boolean(isTrackedThread?.(spawnParentId));

  const poll = async () => {
    if (stopped || polling) return;
    polling = true;
    try {
      for (const dir of codexSessionDayDirs()) {
        let entries;
        try {
          entries = await fs.readdir(dir);
        } catch {
          continue;
        }
        for (const name of entries) {
          if (!name.startsWith('rollout-') || !name.endsWith('.jsonl') || seen.has(name)) continue;
          const filePath = path.join(dir, name);
          const head = await readFirstJsonLine(filePath);
          // First line not flushed yet — leave it for the next poll.
          if (!head) continue;
          seen.add(name);
          const spawn = head?.payload?.source?.subagent?.thread_spawn;
          const childThreadId = head?.payload?.id;
          if (!spawn || !childThreadId || typeof spawn.parent_thread_id !== 'string') continue;
          pending.set(childThreadId, {
            threadId: childThreadId,
            parentThreadId: spawn.parent_thread_id,
            nickname: typeof spawn.agent_nickname === 'string' ? spawn.agent_nickname : undefined,
            role: typeof spawn.agent_role === 'string' ? spawn.agent_role : undefined,
            // Set when the parent named the task (spawn_agent's task_name);
            // null for plain fork_context spawns.
            agentPath: typeof spawn.agent_path === 'string' ? spawn.agent_path : undefined,
            depth: typeof spawn.depth === 'number' ? spawn.depth : undefined,
            filePath,
          });
        }
      }
      // Announce shallowest-first so a nested spawn's parent is always tracked
      // before the child that hangs off it.
      for (const candidate of [...pending.values()].sort(
        (a, b) => (a.depth ?? 0) - (b.depth ?? 0)
      )) {
        if (!isOurs(candidate.parentThreadId)) continue;
        pending.delete(candidate.threadId);
        onSpawn(candidate);
      }
      while (pending.size > PENDING_LIMIT) pending.delete(pending.keys().next().value);
    } finally {
      polling = false;
    }
  };

  const timer = setInterval(() => void poll(), 1000);
  void poll();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
};

export const codexRolloutCommandSummary = (raw) => {
  const command = Array.isArray(raw) ? raw.join(' ') : raw;
  return stringifySummary(command, 80);
};

export const codexSubagentTitle = (spawn) => {
  const taskName =
    typeof spawn?.agentPath === 'string'
      ? spawn.agentPath.split('/').filter(Boolean).pop() ?? ''
      : '';
  // task_name rollouts also carry a random nickname. The path is the stable,
  // user-meaningful delegation label, so prefer it whenever it is available.
  return taskName || spawn?.nickname || 'Codex subagent';
};

const CODEX_UUID_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const codexUuidV7TimestampMs = (id) => {
  if (typeof id !== 'string' || !CODEX_UUID_V7_PATTERN.test(id)) return null;
  const timestamp = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16);
  return Number.isSafeInteger(timestamp) ? timestamp : null;
};

// Codex session and turn ids are timestamp-ordered UUIDv7 values. A forked
// rollout's own turn id is created after the child session id, while every
// replayed turn id was created before it. The embedded millisecond boundary
// remains exact when parent and child share payload.started_at's coarse second.
const codexTurnFollowsSession = (turnId, sessionId) => {
  const turnTimestamp = codexUuidV7TimestampMs(turnId);
  const sessionTimestamp = codexUuidV7TimestampMs(sessionId);
  return (
    typeof turnTimestamp === 'number' &&
    typeof sessionTimestamp === 'number' &&
    turnTimestamp > sessionTimestamp
  );
};

// Subagent rollouts come in multiple shapes:
//
//   agent_path hand-off — verified on codex 0.144.5 and 0.145.0. These can
//     contain a replayed parent prefix with only one session_meta. Suppress the
//     prefix until inter_agent_communication_metadata marks the NEW_TASK
//     hand-off. Fresh task_name spawns use the same boundary without a replay.
//
//   second-meta fork — verified on codex 0.145.0. The subagent's own
//     session_meta comes first, then a SECOND session_meta naming the parent
//     thread, then a verbatim replay of the parent's entire transcript, and
//     only after that the subagent's own turn. The child turn is identified by
//     its UUIDv7 timestamp following the child session id.
//
// Streaming that replay is what made every forked subagent mirror its siblings:
// all of them showed the parent's transcript — including the parent's earlier
// turns, its cumulative token totals, and a task_complete that finished the
// subagent seconds after it started. The child session id is the structural
// fork boundary: the subagent's own task_started is the first turn whose
// UUIDv7 timestamp follows that session id.
export const handleCodexRolloutLine = (value, api, ctx) => {
  if (!value || typeof value !== 'object') return;

  if (value.type === 'session_meta') {
    const id = typeof value.payload?.id === 'string' ? value.payload.id : null;
    if (!ctx.metaSeen) {
      const agentPath = value.payload?.source?.subagent?.thread_spawn?.agent_path;
      ctx.metaSeen = true;
      ctx.threadId = id;
      // Codex 0.144 agent_path rollouts may replay parent history without a
      // second session_meta. Their inter-agent hand-off is the only reliable
      // boundary, so preserve that shape detection alongside the newer fork.
      ctx.awaitingAgentPathHandoff =
        typeof agentPath === 'string' && agentPath.length > 0;
      ctx.live = !ctx.awaitingAgentPathHandoff;
      return;
    }
    // A second session_meta naming a different thread is the parent's, and a
    // replay of the parent's transcript follows it.
    if (id && id !== ctx.threadId) {
      ctx.live = false;
      ctx.replayingFork = true;
    }
    return;
  }
  if (!ctx.metaSeen) {
    // Older/unknown rollout sources have no session_meta ids. Preserve the
    // historical stream-everything behavior for those files.
    ctx.metaSeen = true;
    ctx.live = true;
  }

  const payload = value.payload;
  if (!payload || typeof payload !== 'object') return;

  // The subagent's own turn begins here, which also ends any parent replay.
  if (value.type === 'event_msg' && payload.type === 'task_started') {
    const followsSession = codexTurnFollowsSession(payload.turn_id, ctx.threadId);
    if (ctx.awaitingAgentPathHandoff && !ctx.replayingFork) {
      // The hand-off marker follows task_started in agent_path rollouts. Keep
      // suppressing until it arrives, but retain the child turn id so only its
      // later task_complete can finish the subagent.
      if (followsSession && typeof payload.turn_id === 'string') {
        ctx.pendingOwnTurnId = payload.turn_id;
      }
      return;
    }
    const own = !ctx.replayingFork || followsSession;
    if (own) {
      ctx.live = true;
      ctx.replayingFork = false;
      ctx.awaitingAgentPathHandoff = false;
      ctx.pendingOwnTurnId = null;
      // Pins which turn's completion actually ends this subagent, so a
      // replayed parent task_complete can never finish it early.
      if (!ctx.ownTurnId && typeof payload.turn_id === 'string') ctx.ownTurnId = payload.turn_id;
    }
    return;
  }
  // A fresh-context spawn's own work opens with the inter-agent hand-off.
  if (value.type === 'inter_agent_communication_metadata') {
    // A nested fork can replay a task_name parent's hand-off marker. It still
    // belongs to parent history and must not make the child live.
    if (!ctx.replayingFork) {
      ctx.live = true;
      ctx.awaitingAgentPathHandoff = false;
      if (!ctx.ownTurnId && ctx.pendingOwnTurnId) ctx.ownTurnId = ctx.pendingOwnTurnId;
      ctx.pendingOwnTurnId = null;
    }
    return;
  }
  if (value.type === 'turn_context') {
    const turnId = typeof payload.turn_id === 'string' ? payload.turn_id : null;
    const belongsToChild =
      Boolean(turnId) && (turnId === ctx.ownTurnId || turnId === ctx.pendingOwnTurnId);
    if (belongsToChild) {
      api.metadata({
        model: typeof payload.model === 'string' ? payload.model : undefined,
        reasoningEffort: typeof payload.effort === 'string' ? payload.effort : undefined,
      });
    }
    return;
  }
  if (!ctx.live) {
    // A forked subagent inherits the parent's cumulative token total (the
    // replay runs to millions of tokens on a long parent thread), so remember
    // where the replay left off and report only the subagent's own usage.
    if (value.type === 'event_msg' && payload.type === 'token_count') {
      const total = payload.info?.total_token_usage?.total_tokens;
      if (typeof total === 'number') ctx.tokenBaseline = total;
    }
    return;
  }

  if (value.type === 'event_msg') {
    switch (payload.type) {
      case 'agent_message': {
        if (typeof payload.message === 'string' && payload.message) {
          api.text(ctx.textSeen ? `\n\n${payload.message}` : payload.message);
          ctx.textSeen = true;
        }
        return;
      }
      case 'agent_reasoning': {
        if (typeof payload.text === 'string' && payload.text) api.reasoning(`${payload.text}\n\n`);
        return;
      }
      case 'user_message': {
        // Fresh-context spawns deliver the spawn prompt as the first user
        // message of the subagent's own transcript.
        if (!ctx.promptSeen && typeof payload.message === 'string' && payload.message) {
          ctx.promptSeen = true;
          api.prompt(payload.message);
        }
        return;
      }
      case 'exec_command_begin': {
        api.activity({
          key: typeof payload.call_id === 'string' ? payload.call_id : undefined,
          type: 'command',
          title: `Command - ${codexRolloutCommandSummary(payload.command)}`,
          detail: codexRolloutCommandSummary(payload.command),
          input: formatToolInput(payload.command),
          status: 'running',
        });
        return;
      }
      case 'exec_command_end': {
        if (typeof payload.call_id === 'string') {
          api.activity({
            updateForKey: payload.call_id,
            type: 'result',
            title: 'Command finished',
            output: formatToolOutput(
              payload.aggregated_output ??
                [payload.stdout, payload.stderr].filter(Boolean).join('\n')
            ),
            exitCode: typeof payload.exit_code === 'number' ? payload.exit_code : undefined,
            status:
              typeof payload.exit_code === 'number' && payload.exit_code !== 0
                ? 'error'
                : 'done',
          });
        }
        return;
      }
      case 'patch_apply_end': {
        api.activity({ type: 'tool', title: 'File changes applied', status: 'done' });
        return;
      }
      case 'token_count': {
        const total = payload.info?.total_token_usage?.total_tokens;
        if (typeof total === 'number') {
          api.stats({ totalTokens: Math.max(0, total - (ctx.tokenBaseline ?? 0)) });
        }
        return;
      }
      case 'task_complete': {
        // Only this subagent's own turn ending finishes it.
        if (
          ctx.replayingFork ||
          (ctx.ownTurnId &&
            typeof payload.turn_id === 'string' &&
            payload.turn_id !== ctx.ownTurnId)
        ) {
          return;
        }
        api.finish({ status: 'done' });
        return;
      }
      default:
        return;
    }
  }

  if (value.type === 'response_item') {
    if (payload.type === 'agent_message' && typeof payload.message === 'string') {
      // The NEW_TASK envelope repeats the spawn prompt — surface it as the
      // subagent's prompt, not as transcript text.
      if (!ctx.promptSeen && payload.message.startsWith('Message Type:')) {
        ctx.promptSeen = true;
        const idx = payload.message.indexOf('Payload:');
        if (idx >= 0) api.prompt(payload.message.slice(idx + 'Payload:'.length).trim());
      }
      return;
    }
    if (payload.type === 'custom_tool_call' || payload.type === 'function_call') {
      const input = typeof payload.input === 'string' ? payload.input : payload.arguments;
      if (payload.name === 'update_plan') {
        let args;
        try {
          args = typeof input === 'string' ? JSON.parse(input) : input;
        } catch {
          args = null;
        }
        const activity = codexPlanActivity(args?.plan);
        if (activity) api.activity(activity);
        if (typeof payload.call_id === 'string') {
          if (!ctx.planCallIds) ctx.planCallIds = new Set();
          ctx.planCallIds.add(payload.call_id);
        }
        return;
      }
      api.activity({
        key: typeof payload.call_id === 'string' ? payload.call_id : undefined,
        type: payload.name === 'exec' ? 'command' : 'tool',
        title:
          payload.name === 'exec'
            ? `Command - ${stringifySummary(input, 80)}`
            : `Tool - ${payload.name ?? 'call'}`,
        detail: stringifySummary(input),
        input: formatToolInput(input),
        status: 'running',
      });
      return;
    }
    if (payload.type === 'custom_tool_call_output' || payload.type === 'function_call_output') {
      if (
        typeof payload.call_id === 'string' &&
        ctx.planCallIds?.has(payload.call_id)
      ) {
        ctx.planCallIds.delete(payload.call_id);
        return;
      }
      if (typeof payload.call_id === 'string') {
        api.activity({
          updateForKey: payload.call_id,
          type: 'result',
          title: 'Tool result',
          output: formatToolOutput(payload.output ?? payload.result ?? payload.content),
          status: 'done',
        });
      }
    }
  }
};
