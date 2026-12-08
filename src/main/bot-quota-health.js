import { BOT_ALL_PROVIDERS } from './bot-harness-models.js';

export const BOT_QUOTA_LOW_PERCENT = 85;
export const BOT_QUOTA_EXHAUSTED_PERCENT = 100;
const STALE_LIMIT_MS = 30 * 60_000;

/**
 * Snapshot non-expired harness cooldowns as `{ [providerId]: { until, reason } }`,
 * pruning expired entries from the backing Map when given one.
 */
export const activeHarnessCooldowns = (cooldowns, now = Date.now()) => {
  const out = {};
  if (!cooldowns) return out;
  const entries = cooldowns instanceof Map ? [...cooldowns.entries()] : Object.entries(cooldowns);
  for (const [providerId, raw] of entries) {
    if (typeof providerId !== 'string' || !providerId) continue;
    const until = typeof raw === 'number' ? raw : Number(raw?.until ?? 0);
    if (!Number.isFinite(until) || until <= now) {
      if (cooldowns instanceof Map) cooldowns.delete(providerId);
      continue;
    }
    const reason =
      typeof raw?.reason === 'string' && raw.reason.trim()
        ? raw.reason.trim().slice(0, 240)
        : 'Temporarily unavailable';
    out[providerId] = { until, reason };
  }
  return out;
};

const maxActiveWindowPercent = (report, now) => {
  if (!report || report.status !== 'ok' || !Array.isArray(report.windows)) return null;
  if (Number.isFinite(report.at) && now - report.at > STALE_LIMIT_MS) return null;
  let maxPct = null;
  for (const win of report.windows) {
    if (!win || typeof win !== 'object') continue;
    if (Number.isFinite(win.resetsAt) && win.resetsAt <= now) continue;
    const pct = Number(win.usedPercent);
    if (!Number.isFinite(pct)) continue;
    if (maxPct === null || pct > maxPct) maxPct = pct;
  }
  return maxPct;
};

const claudeSdkQuotaHealth = (claudeSdkLimits, now, lowThreshold) => {
  if (!claudeSdkLimits || typeof claudeSdkLimits !== 'object') return null;
  let health = null;
  for (const entry of Object.values(claudeSdkLimits)) {
    if (!entry || typeof entry !== 'object') continue;
    if (Number.isFinite(entry.resetsAt) && entry.resetsAt <= now) continue;
    if (Number.isFinite(entry.at) && now - entry.at > STALE_LIMIT_MS) continue;
    if (entry.status === 'rejected') return 'exhausted';
    const pct = typeof entry.utilization === 'number' && Number.isFinite(entry.utilization)
      ? (entry.utilization <= 1 ? entry.utilization * 100 : entry.utilization)
      : null;
    if (pct !== null && pct >= BOT_QUOTA_EXHAUSTED_PERCENT) return 'exhausted';
    if (entry.status === 'allowed_warning' || (pct !== null && pct >= lowThreshold)) {
      health = 'low';
    } else if (health === null) {
      health = 'ok';
    }
  }
  return health;
};

/**
 * Compute lightweight `quotaHealth: Record<string, 'ok' | 'low' | 'exhausted'>`
 * for `POST /api/v1/code/bots/heartbeat` and desktop observability.
 * Uses only cached usage meters + passive SDK rate-limit events + active cooldowns.
 */
export const computeBotQuotaHealth = ({
  providerLimits = null,
  claudeSdkLimits = null,
  harnessCooldowns = null,
  providers = BOT_ALL_PROVIDERS,
  now = Date.now(),
  lowThresholdPercent = BOT_QUOTA_LOW_PERCENT,
} = {}) => {
  const cooldowns = activeHarnessCooldowns(harnessCooldowns, now);
  const out = {};
  for (const providerId of providers) {
    if (cooldowns[providerId]) {
      out[providerId] = 'exhausted';
      continue;
    }
    const report = providerLimits?.[providerId] ?? null;
    const maxPct = maxActiveWindowPercent(report, now);
    let level = 'ok';
    if (maxPct !== null) {
      if (maxPct >= BOT_QUOTA_EXHAUSTED_PERCENT) level = 'exhausted';
      else if (maxPct >= lowThresholdPercent) level = 'low';
    }
    if (providerId === 'claude' && level !== 'exhausted') {
      const sdkLevel = claudeSdkQuotaHealth(claudeSdkLimits, now, lowThresholdPercent);
      if (sdkLevel === 'exhausted') level = 'exhausted';
      else if (sdkLevel === 'low' && level === 'ok') level = 'low';
    }
    out[providerId] = level;
  }
  return out;
};
