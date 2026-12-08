import type { BotNotificationPrefs, BotTrustTier } from '../../store/types';
import type { DesktopBot } from '../bots';

// Graceful client layer for Wave 1 Backend REST routes + Wave 1 Desktop Main IPC.
// Every REST call handles 404/405/network/CSP failures cleanly without throwing so
// desktop UI degrades gracefully when running signed out or before backend routes
// are reachable in the current runtime.

export type BotRoutineSchedule =
  | { kind: 'once'; at: number }
  | { kind: 'interval'; everyMinutes: number }
  | { kind: 'daily'; localTime: string; days: number[]; timeZone: string };

export type BotRoutine = {
  id: string;
  botId: string;
  title: string;
  instructions: string;
  schedule: BotRoutineSchedule;
  enabled: boolean;
  useMainModel?: boolean;
  playbookId?: string | null;
  playbookSlug?: string | null;
  playbookOnly?: boolean;
  nextRunAt?: number | null;
  lastRunAt?: number | null;
  runCount?: number;
  createdAt?: number;
  updatedAt?: number;
};

export type BotRoutineInput = {
  title: string;
  instructions: string;
  schedule: BotRoutineSchedule;
  enabled?: boolean;
  useMainModel?: boolean;
};

export type BotRoutineRunOutcome = 'running' | 'replied' | 'silent' | 'failed' | 'dry_run' | 'skipped';

export type BotRoutineRun = {
  id: string;
  routineId: string;
  routineTitle?: string | null;
  botId?: string;
  outcome: BotRoutineRunOutcome | string;
  durationMs?: number | null;
  place?: string | null;
  harness?: string | null;
  model?: string | null;
  errorSnippet?: string | null;
  dryRun?: boolean;
  messageSeq?: number | null;
  startedAt: number;
  finishedAt?: number | null;
};

export type BotContextProjectNote = {
  id: string;
  content: string;
  author?: string;
  createdAt?: number;
};

export type BotTokenBudget = {
  usedTokens: number;
  maxTokens: number;
  earlierTokens?: number;
  summaryTokens?: number;
  workingMemoryTokens?: number;
  recentTokens?: number;
  projectNotesTokens?: number;
  canCompact: boolean;
  forcedTriggerTokens?: number;
};

export type BotContextSnapshot = {
  earlier: string;
  summary: string;
  workingMemory: string;
  projectNotes: BotContextProjectNote[];
  tokenBudget: BotTokenBudget;
  updatedAt?: number | null;
};

export type BotHandoffItem = {
  id: string;
  fromBotId: string;
  fromBotName?: string;
  toBotId: string;
  toBotName?: string;
  goal: string;
  summary?: string;
  status: 'queued' | 'working' | 'blocked' | 'completed' | 'failed' | 'cancelled';
  depth: number;
  chain: string[];
  createdAt: number;
  updatedAt?: number;
};

export type BotApiResult<T extends object = Record<string, unknown>> =
  | ({ ok: true; unavailable?: false } & T)
  | { ok: false; unavailable?: boolean; status?: number; error: string };

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const BOT_API_TIMEOUT_MS = 10_000;

const readJsonSafe = async (response: Response): Promise<Record<string, unknown>> => {
  try {
    const text = await response.text();
    if (!text) return {};
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const apiErrorFrom = (data: Record<string, unknown>, fallback: string): string => {
  if (typeof data.error === 'string' && data.error.trim()) return data.error.trim();
  if (typeof data.message === 'string' && data.message.trim()) return data.message.trim();
  return fallback;
};

export async function botApiRequest<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    body?: unknown;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
  } = {}
): Promise<BotApiResult<{ data: T }>> {
  const fetchFn: FetchLike | undefined = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!fetchFn) {
    return { ok: false, unavailable: true, error: 'Network client is unavailable.' };
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId =
    controller && typeof setTimeout === 'function'
      ? setTimeout(() => controller.abort(), options.timeoutMs ?? BOT_API_TIMEOUT_MS)
      : null;
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetchFn(path, {
      method: options.method ?? 'GET',
      credentials: 'include',
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(controller ? { signal: controller.signal } : {}),
    });
    const payload = await readJsonSafe(response);
    if (!response.ok) {
      const unavailable = response.status === 404 || response.status === 405 || response.status === 501 || response.status === 401;
      return {
        ok: false,
        unavailable,
        status: response.status,
        error: apiErrorFrom(
          payload,
          response.status === 401
            ? 'Sign in on Durango to manage this setting.'
            : response.status === 404
              ? 'This feature requires the updated Durango server.'
              : `Request failed (${response.status}).`
        ),
      };
    }
    return { ok: true, data: payload as T };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      unavailable: true,
      error: /abort/i.test(message) ? 'Request timed out.' : 'Durango server route is not reachable from this window.',
    };
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

// ---------------------------------------------------------------------------
// Stop Reply (Local IPC + Cloud REST)

export type StopBotReplyResult = {
  ok: boolean;
  localStopped: boolean;
  cloudStopped: boolean;
  laneIds: string[];
  cloudUnavailable?: boolean;
  error?: string;
};

export async function stopBotReply(
  input: { botId: string; laneId?: string },
  options?: { fetchImpl?: FetchLike }
): Promise<StopBotReplyResult> {
  const payload = {
    botId: input.botId,
    ...(input.laneId ? { laneId: input.laneId } : {}),
  };
  const stopLocal = async () => {
    const orion = typeof window !== 'undefined' ? window.orion : undefined;
    const fn = orion?.durangoStopBotLane ?? orion?.stopBotLane;
    if (!fn) return { ok: false, stopped: false, laneIds: [] as string[] };
    try {
      return await fn(payload);
    } catch {
      return { ok: false, stopped: false, laneIds: [] as string[] };
    }
  };
  const stopCloud = () =>
    botApiRequest<{ ok?: boolean; cancelledLaneIds?: string[]; cancelledCount?: number }>(
      `/api/bots/${encodeURIComponent(input.botId)}/stop`,
      {
        method: 'POST',
        body: input.laneId ? { laneId: input.laneId } : {},
        fetchImpl: options?.fetchImpl,
      }
    );

  const [localRes, cloudRes] = await Promise.all([stopLocal(), stopCloud()]);
  const localStopped = Boolean(localRes?.ok && localRes.stopped);
  const cloudStopped = cloudRes.ok;
  const laneIds = [
    ...new Set([
      ...(Array.isArray(localRes?.laneIds) ? localRes.laneIds : []),
      ...(cloudRes.ok && Array.isArray(cloudRes.data?.cancelledLaneIds) ? cloudRes.data.cancelledLaneIds : []),
    ]),
  ];
  if (localStopped || cloudStopped) {
    return {
      ok: true,
      localStopped,
      cloudStopped,
      laneIds,
      ...(cloudRes.ok ? {} : { cloudUnavailable: cloudRes.unavailable === true }),
    };
  }
  return {
    ok: false,
    localStopped: false,
    cloudStopped: false,
    laneIds,
    cloudUnavailable: !cloudRes.ok ? cloudRes.unavailable : false,
    error: !cloudRes.ok ? cloudRes.error : 'No active reply to stop.',
  };
}

// ---------------------------------------------------------------------------
// Bot Settings Patch (paused, trustTier, etc.)

export async function patchBotSettings(
  botId: string,
  patch: {
    paused?: boolean;
    trustTier?: BotTrustTier;
    name?: string;
    job?: string;
    emoji?: string | null;
  },
  options?: { fetchImpl?: FetchLike }
): Promise<BotApiResult<{ bot?: DesktopBot }>> {
  const res = await botApiRequest<{ bot?: DesktopBot; ok?: boolean }>(`/api/bots/${encodeURIComponent(botId)}`, {
    method: 'PATCH',
    body: patch,
    fetchImpl: options?.fetchImpl,
  });
  if (!res.ok) return res;
  return { ok: true, ...(res.data.bot ? { bot: res.data.bot } : {}) };
}

// ---------------------------------------------------------------------------
// Routines & Run History

const normalizeRoutine = (raw: unknown, fallbackBotId: string): BotRoutine | null => {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === 'string' ? row.id : typeof row._id === 'string' ? row._id : '';
  if (!id) return null;
  const rawSchedule = (row.schedule && typeof row.schedule === 'object' ? row.schedule : null) as Record<string, unknown> | null;
  let schedule: BotRoutineSchedule = { kind: 'interval', everyMinutes: 60 };
  if (rawSchedule?.kind === 'once' && typeof rawSchedule.at === 'number') {
    schedule = { kind: 'once', at: rawSchedule.at };
  } else if (rawSchedule?.kind === 'interval' && typeof rawSchedule.everyMinutes === 'number') {
    schedule = { kind: 'interval', everyMinutes: rawSchedule.everyMinutes };
  } else if (rawSchedule?.kind === 'daily') {
    schedule = {
      kind: 'daily',
      localTime: typeof rawSchedule.localTime === 'string' ? rawSchedule.localTime : '09:00',
      days: Array.isArray(rawSchedule.days) ? rawSchedule.days.filter((d): d is number => typeof d === 'number') : [1, 2, 3, 4, 5],
      timeZone: typeof rawSchedule.timeZone === 'string' ? rawSchedule.timeZone : 'UTC',
    };
  }
  return {
    id,
    botId: typeof row.botId === 'string' ? row.botId : fallbackBotId,
    title: typeof row.title === 'string' ? row.title : 'Untitled routine',
    instructions: typeof row.instructions === 'string' ? row.instructions : '',
    schedule,
    enabled: row.enabled !== false,
    useMainModel: row.useMainModel === true,
    playbookId: typeof row.playbookId === 'string' ? row.playbookId : null,
    playbookSlug: typeof row.playbookSlug === 'string' ? row.playbookSlug : null,
    playbookOnly: row.playbookOnly === true,
    nextRunAt: typeof row.nextRunAt === 'number' ? row.nextRunAt : null,
    lastRunAt: typeof row.lastRunAt === 'number' ? row.lastRunAt : null,
    runCount: typeof row.runCount === 'number' ? row.runCount : 0,
    createdAt: typeof row.createdAt === 'number' ? row.createdAt : undefined,
    updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : undefined,
  };
};

const normalizeRoutineRun = (raw: unknown): BotRoutineRun | null => {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === 'string' ? row.id : typeof row._id === 'string' ? row._id : '';
  const routineId = typeof row.routineId === 'string' ? row.routineId : '';
  if (!id && !routineId) return null;
  return {
    id: id || `${routineId}:${row.startedAt ?? Date.now()}`,
    routineId,
    routineTitle: typeof row.routineTitle === 'string' ? row.routineTitle : null,
    botId: typeof row.botId === 'string' ? row.botId : undefined,
    outcome: typeof row.outcome === 'string' ? row.outcome : 'running',
    durationMs: typeof row.durationMs === 'number' ? row.durationMs : null,
    place: typeof row.place === 'string' ? row.place : null,
    harness: typeof row.harness === 'string' ? row.harness : null,
    model: typeof row.model === 'string' ? row.model : null,
    errorSnippet: typeof row.errorSnippet === 'string' ? row.errorSnippet : null,
    dryRun: row.dryRun === true,
    messageSeq: typeof row.messageSeq === 'number' ? row.messageSeq : null,
    startedAt: typeof row.startedAt === 'number' ? row.startedAt : typeof row.createdAt === 'number' ? row.createdAt : Date.now(),
    finishedAt: typeof row.finishedAt === 'number' ? row.finishedAt : null,
  };
};

export async function listBotRoutines(
  botId: string,
  options?: { fetchImpl?: FetchLike }
): Promise<BotApiResult<{ routines: BotRoutine[] }>> {
  const res = await botApiRequest<{ routines?: unknown[] }>(`/api/bots/${encodeURIComponent(botId)}/routines`, {
    method: 'GET',
    fetchImpl: options?.fetchImpl,
  });
  if (!res.ok) return res;
  const list = Array.isArray(res.data.routines) ? res.data.routines : [];
  return {
    ok: true,
    routines: list.map((item) => normalizeRoutine(item, botId)).filter((item): item is BotRoutine => item !== null),
  };
}

export async function createBotRoutine(
  botId: string,
  input: BotRoutineInput,
  options?: { fetchImpl?: FetchLike }
): Promise<BotApiResult<{ routine?: BotRoutine }>> {
  const res = await botApiRequest<{ routine?: unknown; id?: string }>(`/api/bots/${encodeURIComponent(botId)}/routines`, {
    method: 'POST',
    body: input,
    fetchImpl: options?.fetchImpl,
  });
  if (!res.ok) return res;
  const routine = normalizeRoutine(res.data.routine ?? (res.data.id ? { id: res.data.id, ...input } : null), botId) ?? undefined;
  return { ok: true, ...(routine ? { routine } : {}) };
}

export async function updateBotRoutine(
  botId: string,
  routineId: string,
  patch: Partial<BotRoutineInput>,
  options?: { fetchImpl?: FetchLike }
): Promise<BotApiResult<{ routine?: BotRoutine }>> {
  const res = await botApiRequest<{ routine?: unknown }>(
    `/api/bots/${encodeURIComponent(botId)}/routines/${encodeURIComponent(routineId)}`,
    {
      method: 'PATCH',
      body: patch,
      fetchImpl: options?.fetchImpl,
    }
  );
  if (!res.ok) return res;
  const routine = normalizeRoutine(res.data.routine, botId) ?? undefined;
  return { ok: true, ...(routine ? { routine } : {}) };
}

export async function deleteBotRoutine(
  botId: string,
  routineId: string,
  options?: { fetchImpl?: FetchLike }
): Promise<BotApiResult> {
  const res = await botApiRequest(`/api/bots/${encodeURIComponent(botId)}/routines/${encodeURIComponent(routineId)}`, {
    method: 'DELETE',
    fetchImpl: options?.fetchImpl,
  });
  if (!res.ok) return res;
  return { ok: true };
}

export async function runBotRoutine(
  botId: string,
  routineId: string,
  input: { dryRun?: boolean } = {},
  options?: { fetchImpl?: FetchLike }
): Promise<BotApiResult<{ runId?: string; dryRun?: boolean; seq?: number }>> {
  const res = await botApiRequest<{ runId?: string; dryRun?: boolean; seq?: number }>(
    `/api/bots/${encodeURIComponent(botId)}/routines/${encodeURIComponent(routineId)}/run`,
    {
      method: 'POST',
      body: { dryRun: input.dryRun === true },
      fetchImpl: options?.fetchImpl,
    }
  );
  if (!res.ok) return res;
  return {
    ok: true,
    ...(typeof res.data.runId === 'string' ? { runId: res.data.runId } : {}),
    ...(typeof res.data.dryRun === 'boolean' ? { dryRun: res.data.dryRun } : {}),
    ...(typeof res.data.seq === 'number' ? { seq: res.data.seq } : {}),
  };
}

export async function listBotRoutineRuns(
  botId: string,
  params: { routineId?: string; limit?: number } = {},
  options?: { fetchImpl?: FetchLike }
): Promise<BotApiResult<{ runs: BotRoutineRun[] }>> {
  const search = new URLSearchParams();
  if (params.routineId) search.set('routineId', params.routineId);
  if (typeof params.limit === 'number' && params.limit > 0) search.set('limit', String(params.limit));
  const query = search.toString();
  const res = await botApiRequest<{ runs?: unknown[] }>(
    `/api/bots/${encodeURIComponent(botId)}/routines/runs${query ? `?${query}` : ''}`,
    {
      method: 'GET',
      fetchImpl: options?.fetchImpl,
    }
  );
  if (!res.ok) return res;
  const list = Array.isArray(res.data.runs) ? res.data.runs : [];
  return {
    ok: true,
    runs: list.map(normalizeRoutineRun).filter((item): item is BotRoutineRun => item !== null),
  };
}

// ---------------------------------------------------------------------------
// Context / Memory / Token Budget Inspector & Compact

const normalizeContextSnapshot = (raw: Record<string, unknown>): BotContextSnapshot => {
  const ctx = (raw.context && typeof raw.context === 'object' ? raw.context : raw) as Record<string, unknown>;
  const rawBudget = (ctx.tokenBudget && typeof ctx.tokenBudget === 'object' ? ctx.tokenBudget : {}) as Record<string, unknown>;
  const rawNotes = Array.isArray(ctx.projectNotes) ? ctx.projectNotes : [];
  const projectNotes: BotContextProjectNote[] = rawNotes
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const row = item as Record<string, unknown>;
      const id = typeof row.id === 'string' ? row.id : typeof row._id === 'string' ? row._id : '';
      const content = typeof row.content === 'string' ? row.content : '';
      if (!content) return null;
      return {
        id: id || `note-${Math.random().toString(36).slice(2, 8)}`,
        content,
        ...(typeof row.author === 'string' ? { author: row.author } : {}),
        ...(typeof row.createdAt === 'number' ? { createdAt: row.createdAt } : {}),
      };
    })
    .filter((item): item is BotContextProjectNote => item !== null);

  const usedTokens = Number(rawBudget.usedTokens ?? rawBudget.totalTokens ?? 0) || 0;
  const maxTokens = Number(rawBudget.maxTokens ?? rawBudget.budgetTokens ?? 128_000) || 128_000;
  return {
    earlier: typeof ctx.earlier === 'string' ? ctx.earlier : '',
    summary: typeof ctx.summary === 'string' ? ctx.summary : '',
    workingMemory: typeof ctx.workingMemory === 'string' ? ctx.workingMemory : '',
    projectNotes,
    tokenBudget: {
      usedTokens,
      maxTokens,
      ...(typeof rawBudget.earlierTokens === 'number' ? { earlierTokens: rawBudget.earlierTokens } : {}),
      ...(typeof rawBudget.summaryTokens === 'number' ? { summaryTokens: rawBudget.summaryTokens } : {}),
      ...(typeof rawBudget.workingMemoryTokens === 'number' ? { workingMemoryTokens: rawBudget.workingMemoryTokens } : {}),
      ...(typeof rawBudget.recentTokens === 'number' ? { recentTokens: rawBudget.recentTokens } : {}),
      ...(typeof rawBudget.projectNotesTokens === 'number' ? { projectNotesTokens: rawBudget.projectNotesTokens } : {}),
      canCompact: rawBudget.canCompact === true,
      ...(typeof rawBudget.forcedTriggerTokens === 'number' ? { forcedTriggerTokens: rawBudget.forcedTriggerTokens } : {}),
    },
    updatedAt: typeof ctx.updatedAt === 'number' ? ctx.updatedAt : null,
  };
};

export async function getBotContext(
  botId: string,
  options?: { fetchImpl?: FetchLike }
): Promise<BotApiResult<{ context: BotContextSnapshot }>> {
  const res = await botApiRequest<Record<string, unknown>>(`/api/bots/${encodeURIComponent(botId)}/context`, {
    method: 'GET',
    fetchImpl: options?.fetchImpl,
  });
  if (!res.ok) return res;
  return { ok: true, context: normalizeContextSnapshot(res.data) };
}

export async function updateBotContext(
  botId: string,
  patch: { earlier?: string; summary?: string; workingMemory?: string },
  options?: { fetchImpl?: FetchLike }
): Promise<BotApiResult<{ context?: BotContextSnapshot }>> {
  const res = await botApiRequest<Record<string, unknown>>(`/api/bots/${encodeURIComponent(botId)}/context`, {
    method: 'PATCH',
    body: patch,
    fetchImpl: options?.fetchImpl,
  });
  if (!res.ok) return res;
  const hasSnapshot = 'tokenBudget' in res.data || 'context' in res.data || 'summary' in res.data;
  return { ok: true, ...(hasSnapshot ? { context: normalizeContextSnapshot(res.data) } : {}) };
}

export async function postBotContextAction(
  botId: string,
  body:
    | { action: 'add_note'; content: string }
    | { action: 'delete_note'; noteId: string }
    | { earlier?: string; summary?: string; workingMemory?: string },
  options?: { fetchImpl?: FetchLike }
): Promise<BotApiResult<{ context?: BotContextSnapshot }>> {
  const res = await botApiRequest<Record<string, unknown>>(`/api/bots/${encodeURIComponent(botId)}/context`, {
    method: 'POST',
    body,
    fetchImpl: options?.fetchImpl,
  });
  if (!res.ok) return res;
  const hasSnapshot = 'tokenBudget' in res.data || 'context' in res.data || 'summary' in res.data;
  return { ok: true, ...(hasSnapshot ? { context: normalizeContextSnapshot(res.data) } : {}) };
}

export async function compactBotContext(
  botId: string,
  options?: { fetchImpl?: FetchLike }
): Promise<BotApiResult<{ compacted?: boolean; message?: string }>> {
  const res = await botApiRequest<{ compacted?: boolean; message?: string }>(
    `/api/bots/${encodeURIComponent(botId)}/compact`,
    {
      method: 'POST',
      body: {},
      fetchImpl: options?.fetchImpl,
    }
  );
  if (!res.ok) return res;
  return {
    ok: true,
    compacted: res.data.compacted !== false,
    ...(typeof res.data.message === 'string' ? { message: res.data.message } : {}),
  };
}

// ---------------------------------------------------------------------------
// Notification Preferences (Quiet Hours / DND / Digest Batching)

export async function getBotNotificationPrefs(
  options?: { fetchImpl?: FetchLike }
): Promise<BotApiResult<{ prefs: Partial<BotNotificationPrefs> }>> {
  const res = await botApiRequest<{ prefs?: Partial<BotNotificationPrefs> } & Partial<BotNotificationPrefs>>(
    '/api/bots/notifications/prefs',
    {
      method: 'GET',
      fetchImpl: options?.fetchImpl,
    }
  );
  if (!res.ok) return res;
  const prefs = res.data.prefs && typeof res.data.prefs === 'object' ? res.data.prefs : res.data;
  return { ok: true, prefs };
}

export async function putBotNotificationPrefs(
  prefs: BotNotificationPrefs,
  options?: { fetchImpl?: FetchLike }
): Promise<BotApiResult<{ prefs: BotNotificationPrefs }>> {
  const res = await botApiRequest<{ prefs?: BotNotificationPrefs } & Partial<BotNotificationPrefs>>(
    '/api/bots/notifications/prefs',
    {
      method: 'PUT',
      body: prefs,
      fetchImpl: options?.fetchImpl,
    }
  );
  if (!res.ok) return res;
  const next = res.data.prefs && typeof res.data.prefs === 'object' ? { ...prefs, ...res.data.prefs } : prefs;
  return { ok: true, prefs: next };
}

// ---------------------------------------------------------------------------
// Schedule formatting helpers (shared by Routines UI & Mission Control)

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export function formatRoutineSchedule(schedule: BotRoutineSchedule): string {
  if (schedule.kind === 'interval') {
    const mins = Math.max(1, Math.round(schedule.everyMinutes));
    if (mins < 60) return `Every ${mins}m`;
    if (mins % 60 === 0) {
      const hours = mins / 60;
      return hours === 1 ? 'Hourly' : `Every ${hours}h`;
    }
    return `Every ${Math.floor(mins / 60)}h ${mins % 60}m`;
  }
  if (schedule.kind === 'once') {
    try {
      return `Once · ${new Date(schedule.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
    } catch {
      return 'Once';
    }
  }
  const days = [...new Set(schedule.days)].sort((a, b) => a - b);
  let dayLabel = 'Daily';
  if (days.length === 5 && days.join(',') === '1,2,3,4,5') dayLabel = 'Weekdays';
  else if (days.length === 2 && days.join(',') === '0,6') dayLabel = 'Weekends';
  else if (days.length > 0 && days.length < 7) dayLabel = days.map((d) => DAY_NAMES[d] ?? '').filter(Boolean).join(', ');
  return `${dayLabel} at ${schedule.localTime}`;
}

export function formatUpcomingCountdown(ms: number | null | undefined, now = Date.now()): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  const delta = ms - now;
  if (delta <= 0) return 'due now';
  const mins = Math.ceil(delta / 60_000);
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `in ${hours}h`;
  const days = Math.round(hours / 24);
  return `in ${days}d`;
}
