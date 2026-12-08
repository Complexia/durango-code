import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, BellOff, Clock, Info, ShieldAlert } from 'lucide-react';
import {
  defaultBotNotificationPrefs,
  defaultDurangoBotAllowedProviders,
  defaultDurangoSettings,
  mergeBotNotificationPrefs,
  mergeDurangoBotsSettings,
  useOrionStore,
  type BotNotificationPrefs,
  type DurangoBotAllowedProvidersSetting,
  type DurangoBotsSettings,
} from '../store';
import type { DurangoBotProviderId, DurangoBotQuotaHealthLevel } from '../types';
import { getBotNotificationPrefs, putBotNotificationPrefs } from './bots/botApiClient';
import {
  BOT_PROVIDER_LABELS,
  BOT_PROVIDER_ORDER,
  formatBotProviderLabel,
  formatCooldownRemaining,
  getActiveCooldowns,
  useBotWorkerState,
} from './bots/botLiveStore';

// Settings → Durango: Durango bots on this computer (main: src/main/bot-replies.js
// signed in, src/main/local-bots.js signed out). Supports multiple local harnesses
// (Claude Code, Codex, Antigravity, Grok, Muse), per-provider opt-in, explicit
// unattended-trigger gating, and Quiet Hours / DND / digest notification prefs.

const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent);
const THIS_DEVICE = isMac ? 'this Mac' : 'this computer';

const DIGEST_INTERVAL_OPTIONS = [
  { value: 30, label: 'Every 30 min' },
  { value: 60, label: 'Hourly' },
  { value: 180, label: 'Every 3 hours' },
  { value: 720, label: 'Twice daily' },
  { value: 1440, label: 'Daily' },
] as const;

const quotaBadgeClass = (level: DurangoBotQuotaHealthLevel | undefined): string => {
  if (level === 'exhausted') return 'bg-red-500/15 text-red-300 ring-1 ring-red-400/30';
  if (level === 'low') return 'bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/30';
  return 'bg-emerald-500/12 text-emerald-300 ring-1 ring-emerald-400/25';
};

const workerStatusText = (status: string | undefined, runningCount: number): string => {
  if (runningCount > 0) return `Running ${runningCount} active ${runningCount === 1 ? 'lane' : 'lanes'}`;
  switch (status) {
    case 'listening':
      return 'Ready & listening';
    case 'running':
      return 'Running';
    case 'busy':
      return 'Busy (at lane limit)';
    case 'paused':
      return 'Paused';
    case 'offline':
      return 'Offline';
    case 'signed_out':
      return 'Signed out (local mode)';
    case 'unavailable':
      return 'No enabled local harness installed';
    case 'off':
      return 'Disabled on this device';
    case 'error':
      return 'Worker error';
    default:
      return 'Idle';
  }
};

export const DurangoBotsSetting: React.FC = () => {
  const durangoSettings = useOrionStore((state) => state.durangoSettings ?? defaultDurangoSettings);
  const setDurangoSettings = useOrionStore((state) => state.setDurangoSettings);
  const bots: DurangoBotsSettings = useMemo(
    () => mergeDurangoBotsSettings(durangoSettings.bots),
    [durangoSettings.bots]
  );
  const allowedProviders: DurangoBotAllowedProvidersSetting = bots.allowedBotProviders ?? defaultDurangoBotAllowedProviders;
  const notificationPrefs: BotNotificationPrefs = bots.notificationPrefs ?? defaultBotNotificationPrefs;

  const workerState = useBotWorkerState();
  const [notifSyncNote, setNotifSyncNote] = useState<string | null>(null);
  const [notifSaving, setNotifSaving] = useState(false);

  const setBots = (updates: Partial<DurangoBotsSettings>) => {
    setDurangoSettings({
      bots: mergeDurangoBotsSettings({ ...bots, ...updates }),
    });
  };

  const setProviderAllowed = (provider: DurangoBotProviderId, checked: boolean) => {
    setBots({
      allowedBotProviders: {
        ...allowedProviders,
        [provider]: checked,
      },
    });
  };

  // Sync notification preferences from backend when reachable.
  useEffect(() => {
    let active = true;
    void getBotNotificationPrefs().then((res) => {
      if (!active || !res.ok) return;
      const merged = mergeBotNotificationPrefs({ ...notificationPrefs, ...res.prefs });
      setDurangoSettings({
        bots: mergeDurangoBotsSettings({
          ...useOrionStore.getState().durangoSettings?.bots,
          notificationPrefs: merged,
        }),
      });
    });
    return () => {
      active = false;
    };
    // Hydrate once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const updateNotificationPrefs = (updates: Partial<BotNotificationPrefs>) => {
    const next = mergeBotNotificationPrefs({ ...notificationPrefs, ...updates });
    setBots({ notificationPrefs: next });
    setNotifSaving(true);
    setNotifSyncNote(null);
    void putBotNotificationPrefs(next).then((res) => {
      setNotifSaving(false);
      if (!res.ok) {
        setNotifSyncNote(res.unavailable ? 'Saved locally on this device (syncs once Durango server is reachable).' : res.error);
      } else {
        setNotifSyncNote(null);
      }
    });
  };

  const availableSet = useMemo(
    () => new Set<DurangoBotProviderId>(workerState?.availableProviders ?? []),
    [workerState?.availableProviders]
  );
  const activeCooldowns = useMemo(
    () => getActiveCooldowns(workerState?.harnessCooldowns),
    [workerState?.harnessCooldowns]
  );
  const antigravityEnabled = bots.enabled && allowedProviders.antigravity;
  const runningCount = workerState?.running?.length ?? 0;

  return (
    <>
      <div className="setting-row">
        <div className="setting-label">
          <div className="setting-label-title flex items-center gap-2">
            <span>Answer your bots on {THIS_DEVICE}</span>
            {workerState && (
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                  runningCount > 0
                    ? 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-400/25'
                    : workerState.status === 'listening'
                      ? 'bg-emerald-500/12 text-emerald-300 ring-1 ring-emerald-400/20'
                      : workerState.status === 'error'
                        ? 'bg-red-500/15 text-red-300 ring-1 ring-red-400/25'
                        : 'bg-white/[0.06] text-neutral-400 ring-1 ring-white/10'
                }`}
              >
                {runningCount > 0 && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />}
                {workerStatusText(workerState.status, runningCount)}
              </span>
            )}
          </div>
          <div className="setting-label-desc">
            On by default. Your Durango bots can reply through your enabled local harnesses on {THIS_DEVICE} —
            Claude Code, Codex, Antigravity, Grok, and Muse — using your own subscriptions, work in allowed
            projects below, and start coding threads in them. Replies set to cloud first, or any reply {THIS_DEVICE}{' '}
            cannot run locally, fall back to Durango&apos;s cloud.
          </div>
        </div>
        <label className="provider-toggle" title={`Answer your bots on ${THIS_DEVICE}`}>
          <input type="checkbox" checked={bots.enabled} onChange={(e) => setBots({ enabled: e.target.checked })} />
          <span />
        </label>
      </div>

      {/* Live provider cooldown banner if any local harness is cooling down */}
      {activeCooldowns.length > 0 && (
        <div
          role="status"
          className="mx-3.5 my-2 flex items-start gap-2 rounded-lg bg-amber-500/10 px-3 py-2 text-[12px] leading-snug text-amber-200 ring-1 ring-amber-400/25"
        >
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-300" />
          <div className="min-w-0 flex-1 space-y-0.5">
            {activeCooldowns.map((cd) => (
              <div key={cd.provider}>
                <span className="font-medium">{formatBotProviderLabel(cd.provider)}</span> cooling down (
                {cd.reason}, {formatCooldownRemaining(cd.remainingMs)} left) — routing to cloud fallback.
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Per-provider local harness toggles */}
      <div className="setting-row !items-start">
        <div className="setting-label w-full">
          <div className="setting-label-title">Allowed local harnesses for bots</div>
          <div className="setting-label-desc">
            Choose which installed providers on {THIS_DEVICE} may answer bot replies. Turn off a provider to keep
            using it interactively without spending its quota on background bot replies.
          </div>
          <div className="mt-2.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {BOT_PROVIDER_ORDER.map((providerId) => {
              const checked = allowedProviders[providerId] !== false;
              const installed = workerState ? availableSet.has(providerId) : null;
              const quota = workerState?.quotaHealth?.[providerId];
              const cooldown = activeCooldowns.find((entry) => entry.provider === providerId);
              return (
                <div
                  key={providerId}
                  className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-[12.5px] transition-colors ${
                    bots.enabled && checked
                      ? 'border-white/[0.1] bg-white/[0.03]'
                      : 'border-white/[0.05] bg-white/[0.015] opacity-75'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-neutral-200">{BOT_PROVIDER_LABELS[providerId]}</span>
                      {installed === true && (
                        <span className="rounded-full bg-white/[0.07] px-1.5 py-px text-[10px] text-neutral-400">
                          Ready
                        </span>
                      )}
                      {installed === false && (
                        <span className="rounded-full bg-white/[0.04] px-1.5 py-px text-[10px] text-neutral-500">
                          Not detected
                        </span>
                      )}
                      {quota && (
                        <span className={`rounded-full px-1.5 py-px text-[10px] font-medium ${quotaBadgeClass(quota)}`}>
                          {quota === 'ok' ? 'Quota OK' : quota === 'low' ? 'Quota low' : 'Quota exhausted'}
                        </span>
                      )}
                    </div>
                    {cooldown && (
                      <div className="mt-0.5 text-[10.5px] text-amber-300/90">
                        Cooling down · {formatCooldownRemaining(cooldown.remainingMs)} left
                      </div>
                    )}
                  </div>
                  <label className="provider-toggle shrink-0" title={`Allow ${BOT_PROVIDER_LABELS[providerId]} for bots`}>
                    <input
                      type="checkbox"
                      disabled={!bots.enabled}
                      checked={checked}
                      onChange={(e) => setProviderAllowed(providerId, e.target.checked)}
                    />
                    <span />
                  </label>
                </div>
              );
            })}
          </div>

          {antigravityEnabled && (
            <div
              data-testid="antigravity-telemetry-notice"
              className="mt-2.5 flex items-start gap-2 rounded-lg bg-sky-500/[0.08] px-3 py-2 text-[11.5px] leading-relaxed text-neutral-300 ring-1 ring-sky-400/20"
            >
              <Info size={14} className="mt-0.5 shrink-0 text-sky-300" />
              <div>
                <span className="font-medium text-neutral-100">Google Antigravity notice (Section 4):</span> On
                consumer Antigravity plans, Google may review Interactions and use them to train models — including
                project notes, files, and connected MCP app data passed to bots — unless Antigravity Telemetry is
                turned off in your Antigravity settings.
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Explicit opt-in for unattended local triggers */}
      <div className="setting-row">
        <div className="setting-label">
          <div className="setting-label-title flex items-center gap-1.5">
            <ShieldAlert size={13} className="text-amber-300/90" />
            <span>Unattended triggers on local subscriptions</span>
          </div>
          <div className="setting-label-desc">
            Off by default. When off, scheduled routines, webhooks, and bot-to-bot wakes route to Durango&apos;s cloud
            instead of running unattended on your local provider subscriptions. Enable only if you want automated
            background triggers to execute locally on {THIS_DEVICE} (external inbound webhooks stay cloud-isolated).
          </div>
        </div>
        <label className="provider-toggle" title="Allow unattended local triggers on this device">
          <input
            type="checkbox"
            disabled={!bots.enabled}
            checked={bots.unattendedLocalTriggers === true}
            onChange={(e) => setBots({ unattendedLocalTriggers: e.target.checked })}
          />
          <span />
        </label>
      </div>

      {/* Per-bot trust tier guidance */}
      <div className="setting-row">
        <div className="setting-label">
          <div className="setting-label-title">Bot access &amp; trust tiers</div>
          <div className="setting-label-desc">
            Configure each bot&apos;s trust tier (<strong>Supervised</strong>, <strong>Workspace Write</strong>, or{' '}
            <strong>Full Access</strong>) from its Edit dialog in the Bots sidebar. Supervised bots escalate
            destructive commands and delegated coding threads for approval.
          </div>
        </div>
      </div>

      {/* Quiet Hours, Do Not Disturb & Digest Batching */}
      <div className="setting-row !items-start">
        <div className="setting-label w-full">
          <div className="setting-label-title flex items-center gap-2">
            <BellOff size={13} className="text-neutral-400" />
            <span>Quiet Hours &amp; Bot Notifications</span>
            {notifSaving && <span className="text-[11px] font-normal text-neutral-500">Saving…</span>}
          </div>
          <div className="setting-label-desc">
            Pause non-urgent bot notifications during Quiet Hours or Do Not Disturb, or batch routine updates into a
            single digest.
          </div>

          <div className="mt-2.5 space-y-2.5 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
            {/* Do Not Disturb */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-[12.5px] font-medium text-neutral-200">Do Not Disturb</div>
                <div className="text-[11.5px] text-neutral-500">
                  Mute bot notifications immediately
                  {notificationPrefs.dndEnabled && notificationPrefs.dndUntil
                    ? ` until ${new Date(notificationPrefs.dndUntil).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
                    : ''}
                  .
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {!notificationPrefs.dndEnabled && (
                  <button
                    type="button"
                    onClick={() => updateNotificationPrefs({ dndEnabled: true, dndUntil: Date.now() + 60 * 60_000 })}
                    className="rounded-md bg-white/[0.06] px-2 py-1 text-[11px] text-neutral-300 hover:bg-white/[0.11]"
                  >
                    1h
                  </button>
                )}
                <label className="provider-toggle" title="Do Not Disturb">
                  <input
                    type="checkbox"
                    checked={notificationPrefs.dndEnabled}
                    onChange={(e) =>
                      updateNotificationPrefs({
                        dndEnabled: e.target.checked,
                        dndUntil: e.target.checked ? notificationPrefs.dndUntil : null,
                      })
                    }
                  />
                  <span />
                </label>
              </div>
            </div>

            {/* Quiet Hours */}
            <div className="border-t border-white/[0.06] pt-2.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-neutral-200">
                    <Clock size={12} className="text-neutral-400" />
                    <span>Quiet Hours</span>
                  </div>
                  <div className="text-[11.5px] text-neutral-500">
                    Hold routine &amp; non-urgent alerts overnight ({notificationPrefs.timeZone}).
                  </div>
                </div>
                <label className="provider-toggle" title="Enable Quiet Hours">
                  <input
                    type="checkbox"
                    checked={notificationPrefs.quietHoursEnabled}
                    onChange={(e) => updateNotificationPrefs({ quietHoursEnabled: e.target.checked })}
                  />
                  <span />
                </label>
              </div>
              {notificationPrefs.quietHoursEnabled && (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-neutral-300">
                  <label className="flex items-center gap-1.5">
                    <span className="text-neutral-500">From</span>
                    <input
                      type="time"
                      value={notificationPrefs.quietStart}
                      onChange={(e) => updateNotificationPrefs({ quietStart: e.target.value })}
                      className="rounded-md border border-white/10 bg-white/[0.05] px-2 py-1 text-[12px] text-neutral-100 outline-none focus:border-white/25"
                    />
                  </label>
                  <label className="flex items-center gap-1.5">
                    <span className="text-neutral-500">to</span>
                    <input
                      type="time"
                      value={notificationPrefs.quietEnd}
                      onChange={(e) => updateNotificationPrefs({ quietEnd: e.target.value })}
                      className="rounded-md border border-white/10 bg-white/[0.05] px-2 py-1 text-[12px] text-neutral-100 outline-none focus:border-white/25"
                    />
                  </label>
                </div>
              )}
            </div>

            {/* Digest Batching */}
            <div className="border-t border-white/[0.06] pt-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-[12.5px] font-medium text-neutral-200">Digest batching</div>
                  <div className="text-[11.5px] text-neutral-500">
                    Collapse routine updates into periodic summaries instead of individual pings.
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {notificationPrefs.digestEnabled && (
                    <select
                      aria-label="Digest interval"
                      value={notificationPrefs.digestIntervalMinutes}
                      onChange={(e) => updateNotificationPrefs({ digestIntervalMinutes: Number(e.target.value) })}
                      className="rounded-md border border-white/10 bg-[#1e1e22] px-2 py-1 text-[11.5px] text-neutral-200 outline-none focus:border-white/25"
                    >
                      {DIGEST_INTERVAL_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  )}
                  <label className="provider-toggle" title="Enable digest batching">
                    <input
                      type="checkbox"
                      checked={notificationPrefs.digestEnabled}
                      onChange={(e) => updateNotificationPrefs({ digestEnabled: e.target.checked })}
                    />
                    <span />
                  </label>
                </div>
              </div>
            </div>

            {/* Urgent Breakthrough */}
            <div className="flex items-center justify-between gap-2 border-t border-white/[0.06] pt-2.5">
              <div>
                <div className="text-[12.5px] font-medium text-neutral-200">Urgent breakthrough</div>
                <div className="text-[11.5px] text-neutral-500">
                  Let &ldquo;Needs you&rdquo; approvals and questions break through Quiet Hours and DND.
                </div>
              </div>
              <label className="provider-toggle" title="Allow urgent Needs you alerts during Quiet Hours">
                <input
                  type="checkbox"
                  checked={notificationPrefs.urgentBreakthrough}
                  onChange={(e) => updateNotificationPrefs({ urgentBreakthrough: e.target.checked })}
                />
                <span />
              </label>
            </div>

            {notifSyncNote && <div className="text-[11px] text-neutral-500">{notifSyncNote}</div>}
          </div>
        </div>
      </div>
    </>
  );
};
