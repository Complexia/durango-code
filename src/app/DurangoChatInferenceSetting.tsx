import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Info, ShieldCheck } from 'lucide-react';
import {
  defaultDurangoChatInferenceAllowedProviders,
  defaultDurangoSettings,
  mergeDurangoChatInferenceSettings,
  useOrionStore,
  type DurangoChatInferenceAccessMode,
  type DurangoChatInferenceAllowedProvidersSetting,
  type DurangoChatInferenceSettings,
} from '../store';
import type {
  DurangoChatInferenceAuthMode,
  DurangoChatInferenceProviderId,
  DurangoChatInferenceProviderState,
  DurangoChatInferenceQuotaHealth,
  DurangoChatInferenceState,
} from '../types';

// Settings → Durango: "Answer Durango Chat on this computer" (main:
// src/main/chat-inference-worker.js + src/main/chat-inference-harnesses.js).
// Completely separate from Bots (DurangoBotsSetting) and Agent Dispatch
// (DurangoDispatchSettings). Strictly opt-in (off by default).

const ACCESS_MODE_OPTIONS: readonly {
  id: DurangoChatInferenceAccessMode;
  label: string;
  description: string;
}[] = [
  {
    id: 'full-access',
    label: 'Full access',
    description: 'Full Durango Code capability: shell, files, browser, desktop control, and all Durango Chat tools.',
  },
  {
    id: 'workspace-write',
    label: 'Workspace write',
    description: 'Read/write files and Durango Chat tools; prompts/declines privileged outside-workspace actions.',
  },
  {
    id: 'read-only',
    label: 'Read-only',
    description: 'Durango Chat tools and read-only inspection only; disables file edits, shell writes, and browser control.',
  },
];

const PROVIDER_ORDER: readonly DurangoChatInferenceProviderId[] = [
  'codex',
  'claude',
  'antigravity',
  'grok',
  'muse',
];

const PROVIDER_META: Record<
  DurangoChatInferenceProviderId,
  { label: string; cli: string }
> = {
  codex: { label: 'Codex', cli: 'codex app-server' },
  claude: { label: 'Claude Code', cli: 'claude' },
  antigravity: { label: 'Antigravity', cli: 'agy acp' },
  grok: { label: 'Grok', cli: 'grok' },
  muse: { label: 'Muse', cli: 'muse' },
};

const quotaBadgeClass = (level: DurangoChatInferenceQuotaHealth | undefined): string => {
  if (level === 'exhausted') return 'bg-red-500/15 text-red-300 ring-1 ring-red-400/30';
  if (level === 'low') return 'bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/30';
  return 'bg-emerald-500/12 text-emerald-300 ring-1 ring-emerald-400/25';
};

const authBadgeInfo = (
  authMode: DurangoChatInferenceAuthMode | undefined,
  planLabel: string | undefined,
  hasModels: boolean
): { label: string; className: string } => {
  if (!hasModels && (!authMode || authMode === 'unknown')) {
    return {
      label: 'Not detected',
      className: 'bg-white/[0.04] text-neutral-500',
    };
  }
  if (authMode === 'subscription') {
    return {
      label: planLabel ? `Subscription · ${planLabel}` : 'Subscription',
      className: 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-400/25',
    };
  }
  if (authMode === 'api_key') {
    return {
      label: 'API key',
      className: 'bg-violet-500/15 text-violet-300 ring-1 ring-violet-400/25',
    };
  }
  return {
    label: hasModels ? 'CLI detected' : 'Not detected',
    className: hasModels
      ? 'bg-white/[0.07] text-neutral-300'
      : 'bg-white/[0.04] text-neutral-500',
  };
};

const formatCooldownLeft = (until: number | undefined): string | null => {
  if (!until) return null;
  const remainingMs = until - Date.now();
  if (remainingMs <= 0) return null;
  const secs = Math.max(1, Math.ceil(remainingMs / 1_000));
  if (secs < 60) return `${secs}s`;
  return `${Math.ceil(secs / 60)}m`;
};

const workerPillInfo = (
  state: DurangoChatInferenceState | null,
  enabled: boolean,
  authenticated: boolean
): { label: string; className: string; pulse?: boolean } => {
  if (!enabled) {
    return {
      label: 'Off',
      className: 'bg-white/[0.06] text-neutral-400 ring-1 ring-white/10',
    };
  }
  if (!authenticated || state?.status === 'signed_out') {
    return {
      label: 'Sign in to connect',
      className: 'bg-white/[0.06] text-neutral-400 ring-1 ring-white/10',
    };
  }
  const activeCount = state?.activeJobs?.length ?? 0;
  if (activeCount > 0 || state?.status === 'running') {
    const count = Math.max(1, activeCount);
    return {
      label: `${count} active ${count === 1 ? 'turn' : 'turns'}`,
      className: 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-400/25',
      pulse: true,
    };
  }
  switch (state?.status) {
    case 'connected':
      return {
        label: 'Connected',
        className: 'bg-emerald-500/12 text-emerald-300 ring-1 ring-emerald-400/20',
      };
    case 'connecting':
      return {
        label: 'Connecting…',
        className: 'bg-sky-500/12 text-sky-300 ring-1 ring-sky-400/20',
      };
    case 'unavailable':
      return {
        label: 'No enabled CLI ready',
        className: 'bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/25',
      };
    case 'offline':
      return {
        label: 'Offline',
        className: 'bg-white/[0.06] text-neutral-400 ring-1 ring-white/10',
      };
    case 'paused':
      return {
        label: 'Paused',
        className: 'bg-white/[0.06] text-neutral-400 ring-1 ring-white/10',
      };
    case 'error':
      return {
        label: 'Connection error',
        className: 'bg-red-500/15 text-red-300 ring-1 ring-red-400/25',
      };
    default:
      return {
        label: 'Off',
        className: 'bg-white/[0.06] text-neutral-400 ring-1 ring-white/10',
      };
  }
};

export const DurangoChatInferenceSetting: React.FC<{ authenticated: boolean }> = ({
  authenticated,
}) => {
  const durangoSettings = useOrionStore(
    (state) => state.durangoSettings ?? defaultDurangoSettings
  );
  const setDurangoSettings = useOrionStore((state) => state.setDurangoSettings);

  const chatInference: DurangoChatInferenceSettings = useMemo(
    () => mergeDurangoChatInferenceSettings(durangoSettings.chatInference),
    [durangoSettings.chatInference]
  );
  const allowedProviders: DurangoChatInferenceAllowedProvidersSetting =
    chatInference.allowedProviders ?? defaultDurangoChatInferenceAllowedProviders;

  const [workerState, setWorkerState] = useState<DurangoChatInferenceState | null>(null);

  useEffect(() => {
    let active = true;
    void window.orion
      ?.getChatInferenceState?.()
      .then((initial) => {
        if (active && initial) setWorkerState(initial);
      })
      .catch(() => {});
    const unsub = window.orion?.onChatInferenceState?.((next) => {
      if (active) setWorkerState(next);
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, []);

  const updateChatInference = (updates: Partial<DurangoChatInferenceSettings>) => {
    setDurangoSettings({
      chatInference: mergeDurangoChatInferenceSettings({
        ...chatInference,
        ...updates,
      }),
    });
  };

  const setProviderAllowed = (
    providerId: DurangoChatInferenceProviderId,
    checked: boolean
  ) => {
    updateChatInference({
      allowedProviders: {
        ...allowedProviders,
        [providerId]: checked,
      },
    });
  };

  const providersById = useMemo(() => {
    const map = new Map<
      DurangoChatInferenceProviderId,
      DurangoChatInferenceProviderState
    >();
    for (const entry of workerState?.providers ?? []) {
      map.set(entry.id, entry);
    }
    return map;
  }, [workerState?.providers]);

  const pill = workerPillInfo(workerState, chatInference.enabled, authenticated);
  const claudeEnabled = chatInference.enabled && allowedProviders.claude;
  const antigravityEnabled = chatInference.enabled && allowedProviders.antigravity;

  return (
    <>
      <div className="setting-row">
        <div className="setting-label">
          <div className="setting-label-title flex items-center gap-2">
            <span>Answer Durango Chat on this computer</span>
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${pill.className}`}
            >
              {pill.pulse && (
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />
              )}
              {pill.label}
            </span>
          </div>
          <div className="setting-label-desc">
            Off by default. Let your Durango Chat web and mobile sessions run directly on
            this computer through your local CLI subscriptions with full Durango Code
            capabilities, memories, and Durango Chat tools.
          </div>
        </div>
        <label
          className="provider-toggle"
          title="Answer Durango Chat on this computer"
        >
          <input
            type="checkbox"
            checked={chatInference.enabled}
            onChange={(e) => updateChatInference({ enabled: e.target.checked })}
          />
          <span />
        </label>
      </div>

      {workerState?.status === 'error' && workerState.error && chatInference.enabled && (
        <div
          role="status"
          className="mx-3.5 my-2 flex items-start gap-2 rounded-lg bg-red-500/10 px-3 py-2 text-[12px] leading-snug text-red-200 ring-1 ring-red-400/25"
        >
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-red-300" />
          <div className="min-w-0 flex-1">{workerState.error}</div>
        </div>
      )}

      {/* Access mode selector (Tailwind pills, no native select) */}
      <div className="setting-row !items-start">
        <div className="setting-label w-full">
          <div className="setting-label-title">Computer access for Durango Chat</div>
          <div className="setting-label-desc">
            Choose what local capabilities Durango Chat sessions can use on this computer.
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {ACCESS_MODE_OPTIONS.map((option) => {
              const active = (chatInference.accessMode ?? 'full-access') === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  disabled={!chatInference.enabled}
                  onClick={() => updateChatInference({ accessMode: option.id })}
                  className={`rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                    active
                      ? 'bg-white/[0.12] text-white ring-1 ring-white/25'
                      : 'bg-white/[0.03] text-neutral-400 ring-1 ring-white/[0.07] hover:bg-white/[0.06] hover:text-neutral-200'
                  } disabled:cursor-not-allowed disabled:opacity-50`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
          <div className="mt-1.5 text-[11px] text-neutral-400">
            {ACCESS_MODE_OPTIONS.find((o) => o.id === (chatInference.accessMode ?? 'full-access'))?.description}
          </div>
        </div>
      </div>

      {/* Per-provider opt-in toggles */}
      <div className="setting-row !items-start">
        <div className="setting-label w-full">
          <div className="setting-label-title">Local CLI providers for Durango Chat</div>
          <div className="setting-label-desc">
            Choose which official local CLIs on this computer appear under the{' '}
            <strong>My computers</strong> tab in Durango Chat.
          </div>

          <div className="mt-2.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {PROVIDER_ORDER.map((providerId) => {
              const meta = PROVIDER_META[providerId];
              const info = providersById.get(providerId);
              const checked = allowedProviders[providerId] !== false;
              const modelCount = info?.modelCount ?? info?.models?.length ?? 0;
              const hasModels = modelCount > 0;
              const authBadge = authBadgeInfo(info?.authMode, info?.planLabel, hasModels);
              const quota = info?.quotaHealth;
              const cooldownLeft = formatCooldownLeft(info?.cooldownUntil);

              return (
                <div
                  key={providerId}
                  className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-[12.5px] transition-colors ${
                    chatInference.enabled && checked
                      ? 'border-white/[0.1] bg-white/[0.03]'
                      : 'border-white/[0.05] bg-white/[0.015] opacity-75'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-neutral-200">{meta.label}</span>
                      <span
                        className={`rounded-full px-1.5 py-px text-[10px] font-medium ${authBadge.className}`}
                      >
                        {authBadge.label}
                      </span>
                      {hasModels && quota && (
                        <span
                          className={`rounded-full px-1.5 py-px text-[10px] font-medium ${quotaBadgeClass(quota)}`}
                        >
                          {quota === 'ok'
                            ? 'Quota OK'
                            : quota === 'low'
                              ? 'Quota low'
                              : 'Quota exhausted'}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-neutral-500">
                      <span>
                        {hasModels
                          ? `${modelCount} ${modelCount === 1 ? 'model' : 'models'}`
                          : 'No models detected'}
                      </span>
                      <span>·</span>
                      <span className="font-mono text-[10px] text-neutral-500">
                        {meta.cli}
                      </span>
                    </div>
                    {cooldownLeft && (
                      <div className="mt-0.5 text-[10.5px] text-amber-300/90">
                        Cooling down · {cooldownLeft} left
                        {info?.cooldownReason ? ` (${info.cooldownReason})` : ''}
                      </div>
                    )}
                  </div>
                  <label
                    className="provider-toggle shrink-0"
                    title={`Allow ${meta.label} for Durango Chat`}
                  >
                    <input
                      type="checkbox"
                      disabled={!chatInference.enabled}
                      checked={checked}
                      onChange={(e) =>
                        setProviderAllowed(providerId, e.target.checked)
                      }
                    />
                    <span />
                  </label>
                </div>
              );
            })}
          </div>

          {/* Privacy & Terms of Service disclosure */}
          <div className="mt-2.5 space-y-1.5">
            <div className="flex items-start gap-2 rounded-lg bg-white/[0.03] px-3 py-2 text-[11.5px] leading-relaxed text-neutral-300 ring-1 ring-white/[0.08]">
              <ShieldCheck size={14} className="mt-0.5 shrink-0 text-emerald-300" />
              <div>
                <span className="font-medium text-neutral-100">
                  Local CLI execution &amp; privacy:
                </span>{' '}
                Each turn drives your unmodified official local CLI under your own sign-in
                with your selected access level, Durango Chat tools, and Durango Code
                capabilities. Provider credentials never leave this computer. Personal use
                only for your own signed-in Durango account.
              </div>
            </div>

            {claudeEnabled && (
              <div className="flex items-start gap-2 rounded-lg bg-amber-500/[0.08] px-3 py-2 text-[11.5px] leading-relaxed text-neutral-300 ring-1 ring-amber-400/20">
                <Info size={14} className="mt-0.5 shrink-0 text-amber-300" />
                <div>
                  <span className="font-medium text-neutral-100">
                    Anthropic Claude Code terms:
                  </span>{' '}
                  Subject to Anthropic&apos;s consumer and Claude Code terms of service.
                  Use only on your own personal computer for personal chats; for hosted
                  or commercial routing, use an Anthropic Console API key under Own API
                  key in Durango Chat.
                </div>
              </div>
            )}

            {antigravityEnabled && (
              <div className="flex items-start gap-2 rounded-lg bg-sky-500/[0.08] px-3 py-2 text-[11.5px] leading-relaxed text-neutral-300 ring-1 ring-sky-400/20">
                <Info size={14} className="mt-0.5 shrink-0 text-sky-300" />
                <div>
                  <span className="font-medium text-neutral-100">
                    Google Antigravity notice:
                  </span>{' '}
                  Communicates strictly through the official{' '}
                  <code className="font-mono text-[11px]">agy acp</code> interface. On
                  consumer Antigravity plans, Google may review Interactions and use them
                  to train models unless Antigravity Telemetry is turned off in your
                  Antigravity settings.
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
};
