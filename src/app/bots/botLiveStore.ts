import { useSyncExternalStore } from 'react';
import type {
  DurangoBotHarnessCooldown,
  DurangoBotLiveUpdate,
  DurangoBotProviderId,
  DurangoBotQuotaHealthLevel,
  DurangoBotWorkerState,
} from '../../types';
import { LOCAL_BOT_PLACE, type BotReplyTrace, type DesktopBotLive } from '../bots';

// Shared zero-lag live store for main-process Bot Worker State and Live Reply Updates.
// Subscribes once to window.orion.onDurangoBotWorkerState / onDurangoBotLiveUpdate so
// Settings, Sidebar, BotPane, and Mission Control stay in lockstep without poll lag.

export type ActiveProviderCooldown = {
  provider: string;
  until: number;
  reason: string;
  remainingMs: number;
};

export type BotLiveSnapshot = {
  workerState: DurangoBotWorkerState | null;
  liveByBotId: ReadonlyMap<string, readonly DurangoBotLiveUpdate[]>;
  completedTraces: ReadonlyMap<string, BotReplyTrace>;
};

const MAX_COMPLETED_TRACES = 120;
const STALE_LIVE_MS = 10 * 60_000;

let workerState: DurangoBotWorkerState | null = null;
const liveLanesByBot = new Map<string, Map<string, DurangoBotLiveUpdate>>();
const laneStartTimes = new Map<string, number>();
const completedTraces = new Map<string, BotReplyTrace>();
const listeners = new Set<() => void>();
let subscribed = false;

let snapshot: BotLiveSnapshot = {
  workerState: null,
  liveByBotId: new Map(),
  completedTraces: new Map(),
};

const rebuildSnapshot = () => {
  const liveByBotId = new Map<string, readonly DurangoBotLiveUpdate[]>();
  for (const [botId, lanes] of liveLanesByBot) {
    if (lanes.size > 0) {
      liveByBotId.set(botId, [...lanes.values()].sort((a, b) => a.updatedAt - b.updatedAt));
    }
  }
  snapshot = {
    workerState,
    liveByBotId,
    completedTraces: new Map(completedTraces),
  };
  for (const listener of listeners) listener();
};

const recordCompletedTrace = (update: DurangoBotLiveUpdate) => {
  const startedAt =
    laneStartTimes.get(update.laneId) ??
    update.toolTimeline?.[0]?.startedAt ??
    null;
  const finishedAt = update.updatedAt || Date.now();
  const durationMs = startedAt ? Math.max(0, finishedAt - startedAt) : null;
  const trace: BotReplyTrace = {
    place: update.place === 'machine' ? LOCAL_BOT_PLACE : update.place,
    harness: update.harness ?? null,
    model: update.modelId ?? null,
    durationMs,
    startedAt,
    finishedAt,
    toolCalls: (update.toolTimeline ?? []).map((step) => ({
      id: step.id,
      name: step.name,
      label: step.label,
      startedAt: step.startedAt,
      endedAt: step.endedAt,
      durationMs: step.endedAt ? Math.max(0, step.endedAt - step.startedAt) : undefined,
      status: step.status,
    })),
  };
  if (update.replyMessageId) {
    completedTraces.delete(update.replyMessageId);
    completedTraces.set(update.replyMessageId, trace);
  }
  const latestKey = `latest:${update.botId}`;
  completedTraces.delete(latestKey);
  completedTraces.set(latestKey, trace);
  while (completedTraces.size > MAX_COMPLETED_TRACES) {
    const oldest = completedTraces.keys().next().value;
    if (!oldest) break;
    completedTraces.delete(oldest);
  }
};

export const applyBotWorkerState = (next: DurangoBotWorkerState | null) => {
  workerState = next;
  // Prune any live lane entries that have been stale for too long if worker says nothing is running.
  const now = Date.now();
  const activeLaneIds = new Set((next?.running ?? []).map((lane) => lane.laneId));
  for (const [botId, lanes] of liveLanesByBot) {
    for (const [laneId, update] of lanes) {
      if (!activeLaneIds.has(laneId) && now - update.updatedAt > STALE_LIVE_MS) {
        lanes.delete(laneId);
        laneStartTimes.delete(laneId);
      }
    }
    if (lanes.size === 0) liveLanesByBot.delete(botId);
  }
  rebuildSnapshot();
};

export const applyBotLiveUpdate = (update: DurangoBotLiveUpdate) => {
  if (!update || !update.botId || !update.laneId) return;
  let lanes = liveLanesByBot.get(update.botId);
  if (update.status === 'running') {
    if (!laneStartTimes.has(update.laneId)) {
      laneStartTimes.set(update.laneId, update.toolTimeline?.[0]?.startedAt ?? update.updatedAt ?? Date.now());
    }
    if (!lanes) {
      lanes = new Map();
      liveLanesByBot.set(update.botId, lanes);
    }
    lanes.set(update.laneId, update);
  } else {
    if (update.status === 'finished') {
      recordCompletedTrace(update);
    }
    lanes?.delete(update.laneId);
    if (lanes && lanes.size === 0) liveLanesByBot.delete(update.botId);
    laneStartTimes.delete(update.laneId);
  }
  rebuildSnapshot();
};

export const clearBotLiveLane = (botId: string, laneId?: string) => {
  if (!botId) return;
  const lanes = liveLanesByBot.get(botId);
  if (!lanes) return;
  if (laneId) {
    lanes.delete(laneId);
    laneStartTimes.delete(laneId);
  } else {
    for (const id of lanes.keys()) laneStartTimes.delete(id);
    lanes.clear();
  }
  if (lanes.size === 0) liveLanesByBot.delete(botId);
  rebuildSnapshot();
};

export const resetBotLiveStoreForTest = () => {
  workerState = null;
  liveLanesByBot.clear();
  laneStartTimes.clear();
  completedTraces.clear();
  rebuildSnapshot();
};

const ensureSubscribed = () => {
  if (subscribed || typeof window === 'undefined' || !window.orion) return;
  subscribed = true;
  void window.orion
    .durangoBotWorkerState?.()
    .then((initial) => {
      if (initial) applyBotWorkerState(initial);
    })
    .catch(() => {});
  window.orion.onDurangoBotWorkerState?.((state) => {
    applyBotWorkerState(state);
  });
  window.orion.onDurangoBotLiveUpdate?.((update) => {
    applyBotLiveUpdate(update);
  });
};

const subscribe = (listener: () => void) => {
  ensureSubscribed();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const getSnapshot = () => snapshot;

export const useBotLiveSnapshot = (): BotLiveSnapshot => useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

export const useBotWorkerState = (): DurangoBotWorkerState | null => useBotLiveSnapshot().workerState;

const EMPTY_LIVE: readonly DurangoBotLiveUpdate[] = [];

export const useBotLiveUpdates = (botId: string): readonly DurangoBotLiveUpdate[] =>
  useBotLiveSnapshot().liveByBotId.get(botId) ?? EMPTY_LIVE;

export const useBotCompletedTrace = (messageId: string): BotReplyTrace | null =>
  useBotLiveSnapshot().completedTraces.get(messageId) ?? null;

// ---------------------------------------------------------------------------
// Pure helpers for merging zero-lag IPC live updates with polled live replies

export function mergeLiveRepliesWithIpc(
  polledLive: readonly DesktopBotLive[],
  ipcUpdates: readonly DurangoBotLiveUpdate[],
  storedMessageIds: ReadonlySet<string>
): DesktopBotLive[] {
  const byKey = new Map<string, DesktopBotLive>();
  const order: string[] = [];

  for (const item of polledLive) {
    if (storedMessageIds.has(item.messageId)) continue;
    byKey.set(item.messageId, item);
    order.push(item.messageId);
  }

  for (const update of ipcUpdates) {
    if (update.status !== 'running') continue;
    const messageId = update.replyMessageId || `ipc:${update.laneId}`;
    if (update.replyMessageId && storedMessageIds.has(update.replyMessageId)) continue;

    // Match an existing polled row by exact messageId or by laneId, or upgrade a single local machine row.
    let matchKey = byKey.has(messageId) ? messageId : null;
    if (!matchKey) {
      for (const [key, existing] of byKey) {
        if (existing.laneId && existing.laneId === update.laneId) {
          matchKey = key;
          break;
        }
      }
    }
    const existing = matchKey ? byKey.get(matchKey) : undefined;
    const merged: DesktopBotLive = {
      messageId: existing?.messageId ?? messageId,
      laneId: update.laneId,
      place: existing?.place && existing.place !== 'cloud' ? existing.place : LOCAL_BOT_PLACE,
      content: update.text.length >= (existing?.content.length ?? 0) ? update.text : (existing?.content ?? update.text),
      activeTool: update.activeTool ?? existing?.activeTool ?? null,
      harness: update.harness ?? existing?.harness ?? null,
      modelId: update.modelId ?? existing?.modelId ?? null,
      toolTimeline: update.toolTimeline?.length ? update.toolTimeline : existing?.toolTimeline,
      startedAt: existing?.startedAt ?? update.toolTimeline?.[0]?.startedAt ?? update.updatedAt,
      updatedAt: update.updatedAt,
      seq: existing?.seq ?? null,
      firstSeq: existing?.firstSeq ?? null,
    };
    const key = matchKey ?? messageId;
    if (!byKey.has(key)) order.push(key);
    byKey.set(key, merged);
  }

  return order.map((key) => byKey.get(key)!).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Provider display names, cooldowns & quota health helpers

export const BOT_PROVIDER_LABELS: Record<DurangoBotProviderId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  grok: 'Grok',
  muse: 'Muse',
};

export const BOT_PROVIDER_ORDER: readonly DurangoBotProviderId[] = ['claude', 'codex', 'antigravity', 'grok', 'muse'];

export const formatBotProviderLabel = (provider: string | null | undefined): string => {
  if (!provider) return '';
  const key = provider.trim().toLowerCase() as DurangoBotProviderId;
  return BOT_PROVIDER_LABELS[key] ?? provider;
};

export function getActiveCooldowns(
  cooldowns: Record<string, DurangoBotHarnessCooldown> | null | undefined,
  now = Date.now()
): ActiveProviderCooldown[] {
  if (!cooldowns) return [];
  const out: ActiveProviderCooldown[] = [];
  for (const [provider, entry] of Object.entries(cooldowns)) {
    if (!entry || typeof entry.until !== 'number') continue;
    const remainingMs = entry.until - now;
    if (remainingMs <= 0) continue;
    out.push({
      provider,
      until: entry.until,
      reason: entry.reason || 'rate limit / quota cooldown',
      remainingMs,
    });
  }
  return out.sort((a, b) => b.remainingMs - a.remainingMs);
}

export function formatCooldownRemaining(remainingMs: number): string {
  const secs = Math.max(1, Math.ceil(remainingMs / 1_000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.ceil(secs / 60);
  return `${mins}m`;
}

export function summarizeQuotaAlerts(
  quotaHealth: Record<string, DurangoBotQuotaHealthLevel> | null | undefined
): Array<{ provider: string; level: 'low' | 'exhausted' }> {
  if (!quotaHealth) return [];
  const out: Array<{ provider: string; level: 'low' | 'exhausted' }> = [];
  for (const [provider, level] of Object.entries(quotaHealth)) {
    if (level === 'low' || level === 'exhausted') out.push({ provider, level });
  }
  return out.sort((a, b) => (a.level === 'exhausted' ? -1 : 1) - (b.level === 'exhausted' ? -1 : 1));
}
