import { type FormEvent, useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  BookMarked,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  FolderOpen,
  Ghost,
  History,
  Plug,
  Plus,
  RefreshCw,
  Sparkles,
  SquareArrowOutUpRight,
  Trash2,
  X,
} from 'lucide-react';
import {
  defaultBrowserSettings,
  useOrionStore,
  type ProviderBrowserMode,
  type ProviderId,
  type ProviderRuntimeOptions,
  type ProviderSettings,
} from '../store';
import { agentProviders } from '../agentCatalog';
import { claudeBrowserSetting, universalProviderBrowserSetting } from '../shared/browser-mode.js';
import { deriveChromeExtensionSetupModel, type ChromeSetupStepState } from './chromeExtensionSetup';
import { SelectMenu } from './SelectMenu';

// Providers configured via the unified SelectMenu browser rows (Claude has its
// own row with the legacy Claude in Chrome option; Codex has its own row in
// SettingsPage.tsx).
const UNIVERSAL_PROVIDERS: ProviderId[] = ['antigravity', 'grok', 'cursor', 'kimi', 'opencode', 'fx', 'muse'];

/** Claude's effective setting, backed by the shared runtime mode resolver. */
export const claudeBrowserMode = (
  options: ProviderRuntimeOptions | undefined,
  chromeConnected = false
): ProviderBrowserMode => claudeBrowserSetting(options, { chromeConnected });

const providerBrowserMode = (
  options: ProviderRuntimeOptions | undefined,
  chromeConnected = false
): ProviderBrowserMode => universalProviderBrowserSetting(options, { chromeConnected });

type BrowserSettingsProps = {
  providerSettings: ProviderSettings;
  setProviderOptions: (id: ProviderId, options: Partial<ProviderRuntimeOptions>) => void;
};

/** Settings → Computer Use → Browser use: Durango Chrome Extension, built-in browser, and provider modes. */
export const BuiltinBrowserSettings = ({ providerSettings, setProviderOptions }: BrowserSettingsProps) => {
  const browserSettings = useOrionStore((state) => state.browserSettings ?? defaultBrowserSettings);
  const setBrowserSettings = useOrionStore((state) => state.setBrowserSettings);
  const [clearState, setClearState] = useState<'idle' | 'clearing' | 'cleared' | 'failed'>('idle');
  const [chromeStatus, setChromeStatus] = useState<OrionChromeExtensionStatus | null>(null);
  const [refreshingChromeStatus, setRefreshingChromeStatus] = useState(false);
  const [installState, setInstallState] = useState<'idle' | 'installing' | 'installed' | 'failed'>('idle');
  const [installError, setInstallError] = useState<string | null>(null);
  const [playbooks, setPlaybooks] = useState<OrionBrowserPlaybookSummary[]>([]);
  const [playbooksExpanded, setPlaybooksExpanded] = useState(true);
  const [deletingPlaybookId, setDeletingPlaybookId] = useState<string | null>(null);
  const [playbookError, setPlaybookError] = useState<string | null>(null);
  const [runTimelines, setRunTimelines] = useState<OrionBrowserRunTimeline[]>([]);
  const [runsExpanded, setRunsExpanded] = useState(true);
  const [expandedRunIds, setExpandedRunIds] = useState<Record<string, boolean>>({});
  const [promotingRunId, setPromotingRunId] = useState<string | null>(null);
  const [runTimelineError, setRunTimelineError] = useState<string | null>(null);
  const [ghostDomains, setGhostDomains] = useState<OrionBrowserGhostDomainEntry[]>([]);
  const [ghostDomainInput, setGhostDomainInput] = useState('');
  const [savingGhostDomain, setSavingGhostDomain] = useState(false);
  const [removingGhostDomain, setRemovingGhostDomain] = useState<string | null>(null);
  const [ghostDomainError, setGhostDomainError] = useState<string | null>(null);

  const loadPlaybooks = useCallback(async () => {
    try {
      const res = await window.orion?.browser?.listPlaybooks?.();
      if (res?.ok && Array.isArray(res.playbooks)) {
        setPlaybooks(res.playbooks);
        setPlaybookError(null);
      }
    } catch {}
  }, []);

  const loadRunTimelines = useCallback(async () => {
    try {
      const res = await window.orion?.browser?.listRunTimelines?.({ limit: 15 });
      if (res?.ok && Array.isArray(res.runs)) {
        setRunTimelines(res.runs);
        setRunTimelineError(null);
      }
    } catch {}
  }, []);

  const loadGhostDomains = useCallback(async () => {
    try {
      const res = await window.orion?.browser?.listGhostDomains?.();
      if (res?.ok && Array.isArray(res.domains)) {
        setGhostDomains(res.domains);
        setGhostDomainError(null);
      }
    } catch {}
  }, []);

  useEffect(() => {
    void loadPlaybooks();
    const unsubscribe = window.orion?.onBrowserPlaybooksChanged?.(() => {
      void loadPlaybooks();
    });
    return () => {
      unsubscribe?.();
    };
  }, [loadPlaybooks]);

  useEffect(() => {
    void loadRunTimelines();
    const unsubscribe = window.orion?.onBrowserTimelinesChanged?.(() => {
      void loadRunTimelines();
    });
    return () => {
      unsubscribe?.();
    };
  }, [loadRunTimelines]);

  useEffect(() => {
    void loadGhostDomains();
    const unsubscribe = window.orion?.onBrowserGhostDomainsChanged?.((event) => {
      if (Array.isArray(event?.domains)) {
        setGhostDomains(event.domains);
        setGhostDomainError(null);
      } else {
        void loadGhostDomains();
      }
    });
    return () => {
      unsubscribe?.();
    };
  }, [loadGhostDomains]);

  const handleAddGhostDomain = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = ghostDomainInput.trim();
    if (!trimmed || savingGhostDomain) return;
    setSavingGhostDomain(true);
    setGhostDomainError(null);
    try {
      const res = await window.orion?.browser?.setGhostDomain?.({ domain: trimmed, allowed: true });
      if (res?.ok) {
        if (Array.isArray(res.domains)) setGhostDomains(res.domains);
        setGhostDomainInput('');
      } else {
        setGhostDomainError(res?.error ?? 'Could not allow domain.');
      }
    } catch (error) {
      setGhostDomainError(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingGhostDomain(false);
    }
  };

  const handleRemoveGhostDomain = async (domain: string) => {
    setRemovingGhostDomain(domain);
    setGhostDomainError(null);
    try {
      const res = await window.orion?.browser?.setGhostDomain?.({ domain, allowed: false });
      if (res?.ok) {
        if (Array.isArray(res.domains)) setGhostDomains(res.domains);
        else setGhostDomains((prev) => prev.filter((item) => item.domain !== domain));
      } else {
        setGhostDomainError(res?.error ?? 'Could not remove domain.');
      }
    } catch (error) {
      setGhostDomainError(error instanceof Error ? error.message : String(error));
    } finally {
      setRemovingGhostDomain(null);
    }
  };

  const handleDeletePlaybook = async (id: string) => {
    setDeletingPlaybookId(id);
    setPlaybookError(null);
    try {
      const res = await window.orion?.browser?.deletePlaybook?.(id);
      if (res?.ok) {
        setPlaybooks((prev) => prev.filter((item) => item.id !== id));
      } else {
        setPlaybookError(res?.error ?? 'Could not delete playbook.');
      }
    } catch (error) {
      setPlaybookError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeletingPlaybookId(null);
    }
  };

  const handlePromoteRunToPlaybook = async (runId: string) => {
    setPromotingRunId(runId);
    setRunTimelineError(null);
    try {
      const res = await window.orion?.browser?.promoteRunToPlaybook?.({ runId });
      if (res?.ok) {
        const compiledId = res.id ?? `saved-${runId}`;
        setRunTimelines((prev) =>
          prev.map((run) => (run.runId === runId ? { ...run, compiledPlaybookId: compiledId } : run))
        );
        void loadPlaybooks();
      } else {
        setRunTimelineError(res?.error ?? 'Could not save run as playbook.');
      }
    } catch (error) {
      setRunTimelineError(error instanceof Error ? error.message : String(error));
    } finally {
      setPromotingRunId(null);
    }
  };

  const toggleRunExpanded = (runId: string) => {
    setExpandedRunIds((prev) => ({ ...prev, [runId]: !prev[runId] }));
  };

  const formatDurationMs = (ms?: number) => {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60_000) {
      const seconds = ms / 1000;
      const formatted = seconds >= 10 ? seconds.toFixed(1) : seconds.toFixed(2);
      return `${formatted.replace(/\.?0+$/, '')}s`;
    }
    const mins = Math.floor(ms / 60_000);
    const secs = Math.round((ms % 60_000) / 1000);
    return `${mins}m ${secs}s`;
  };

  const runStatusBadgeClass = (status: string) => {
    const normalized = (status || '').toLowerCase();
    if (normalized === 'done' || normalized === 'ok' || normalized === 'completed' || normalized === 'success') {
      return 'border-emerald-400/25 bg-emerald-500/10 text-emerald-300';
    }
    if (
      normalized === 'escalated' ||
      normalized === 'handoff' ||
      normalized === 'cancelled' ||
      normalized === 'canceled' ||
      normalized === 'paused'
    ) {
      return 'border-amber-400/25 bg-amber-500/10 text-amber-300';
    }
    if (normalized === 'failed' || normalized === 'error') {
      return 'border-red-400/25 bg-red-500/10 text-red-300';
    }
    return 'border-white/10 bg-white/[0.06] text-zinc-300';
  };

  const stepStatusDotClass = (status: string) => {
    const normalized = (status || '').toLowerCase();
    if (normalized === 'done' || normalized === 'ok' || normalized === 'completed' || normalized === 'success') {
      return 'bg-emerald-400';
    }
    if (normalized === 'escalated' || normalized === 'handoff' || normalized === 'skipped' || normalized === 'healed') {
      return 'bg-amber-400';
    }
    if (normalized === 'failed' || normalized === 'error') {
      return 'bg-red-400';
    }
    return 'bg-zinc-400';
  };

  const originHostLabel = (origin: string) => {
    try {
      return new URL(origin).host;
    } catch {
      return origin.replace(/^https?:\/\//, '');
    }
  };

  const refreshChromeStatus = useCallback(async () => {
    setRefreshingChromeStatus(true);
    try {
      const status = await window.orion?.browser?.chromeStatus?.();
      if (status) setChromeStatus(status);
    } catch {
    } finally {
      setRefreshingChromeStatus(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const loadStatus = async () => {
      try {
        const status = await window.orion?.browser?.chromeStatus?.();
        if (active && status) setChromeStatus(status);
      } catch {}
    };
    void loadStatus();
    const handleFocus = () => {
      void loadStatus();
    };
    window.addEventListener('focus', handleFocus);
    const unsubscribe = window.orion?.onBrowserChromeState?.((bridgeState) => {
      let connectionChanged = false;
      setChromeStatus((prev) => {
        if (!prev) {
          connectionChanged = true;
          return prev;
        }
        connectionChanged = prev.connected !== bridgeState.connected;
        return {
          ...prev,
          connected: bridgeState.connected,
          extensionInstalled: bridgeState.connected ? true : prev.extensionInstalled,
          extensionEnabled: bridgeState.connected ? true : prev.extensionEnabled,
          tabCount: bridgeState.tabCount,
          agentTabCount: bridgeState.agentTabCount,
          sharedTabCount: bridgeState.sharedTabCount,
        };
      });
      if (connectionChanged) {
        void loadStatus();
      }
    });
    return () => {
      active = false;
      window.removeEventListener('focus', handleFocus);
      unsubscribe?.();
    };
  }, []);

  const handleInstallNativeHost = async () => {
    setInstallState('installing');
    setInstallError(null);
    try {
      const result = await window.orion?.browser?.installChromeHost?.();
      if (result?.ok) {
        setInstallState('installed');
        if (result.status) setChromeStatus(result.status);
        else {
          const fresh = await window.orion?.browser?.chromeStatus?.();
          if (fresh) setChromeStatus(fresh);
        }
      } else {
        setInstallState('failed');
        if (result?.status) setChromeStatus(result.status);
        setInstallError(result?.error ?? 'Could not install the Native Messaging host.');
      }
    } catch (error) {
      setInstallState('failed');
      setInstallError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleOpenExtensionFolder = async () => {
    setInstallError(null);
    const result = await window.orion?.browser?.openChromeExtensionFolder?.();
    if (result && !result.ok) {
      setInstallError(result.error ?? 'Could not open the Chrome extension folder.');
    }
  };

  const handleOpenChromeWebStore = async (url: string) => {
    setInstallError(null);
    try {
      await window.orion?.openExternalUrl?.(url);
    } catch (error) {
      setInstallError(error instanceof Error ? error.message : String(error));
    }
  };

  const chromeSetup = deriveChromeExtensionSetupModel(chromeStatus);

  const renderChecklistIcon = (state: ChromeSetupStepState) => {
    if (state === 'done') {
      return (
        <span
          className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-emerald-400/35 bg-emerald-500/15 text-emerald-300"
          aria-label="Complete"
        >
          <Check size={10.5} strokeWidth={2.5} />
        </span>
      );
    }
    if (state === 'warning') {
      return (
        <span
          className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-amber-400/35 bg-amber-500/15 text-amber-300"
          aria-label="Action needed"
        >
          <AlertCircle size={10.5} strokeWidth={2.3} />
        </span>
      );
    }
    if (state === 'missing') {
      return (
        <span
          className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-red-400/35 bg-red-500/15 text-red-300"
          aria-label="Missing"
        >
          <X size={10.5} strokeWidth={2.5} />
        </span>
      );
    }
    return (
      <span
        className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-white/15 bg-white/[0.04] text-zinc-400"
        aria-label="Waiting"
      >
        <Circle size={8} />
      </span>
    );
  };

  return (
    <>
      <div className="setting-row setting-row-stacked">
        <div className="flex w-full items-start justify-between gap-3">
          <div className="setting-label">
            <div className="setting-label-title">Durango Chrome Extension (all models)</div>
            <div className="setting-label-desc">
              Lets every model (Claude, Codex, Antigravity, Grok, Kimi, OpenCode, fx, Muse) use your signed-in browser
              through the unified <code>browser_*</code> tools — with isolated &ldquo;Durango&rdquo; tab groups, 1-click
              Take over / Hand back, and read-only protection on your existing tabs until you share one.
              <br />
              The Native Messaging host is installed and refreshed automatically whenever Durango Code launches.
            </div>
          </div>
          <span className={`provider-status-chip shrink-0 ${chromeSetup.chipClass}`}>{chromeSetup.chipLabel}</span>
        </div>

        <div
          className="mt-2 flex w-full flex-col gap-1.5 rounded-lg border border-white/10 bg-white/[0.025] p-2.5"
          role="list"
          aria-label="Durango Chrome Extension setup checklist"
        >
          {chromeSetup.steps.map((step) => (
            <div key={step.id} className="flex items-start gap-2.5 text-xs" role="listitem">
              {renderChecklistIcon(step.state)}
              <div className="min-w-0 flex-1">
                <span className="font-medium text-zinc-100">{step.label}</span>
                <span className="text-zinc-400"> — {step.summary}</span>
              </div>
            </div>
          ))}
        </div>

        {chromeSetup.guidance && (
          <div className="mt-1.5 w-full text-xs text-zinc-300">{chromeSetup.guidance}</div>
        )}

        {installError && <div className="mt-1 w-full text-xs text-red-400">{installError}</div>}

        <div className="setting-row-actions mt-2 flex-wrap gap-2">
          {chromeSetup.webStoreUrl ? (
            <>
              <button
                type="button"
                className="provider-auth-button"
                onClick={() => {
                  void handleOpenChromeWebStore(chromeSetup.webStoreUrl);
                }}
              >
                <SquareArrowOutUpRight size={13} />
                Add from Chrome Web Store
              </button>
              <button
                type="button"
                className="provider-auth-button"
                onClick={() => {
                  void handleOpenExtensionFolder();
                }}
              >
                <FolderOpen size={13} />
                Open Extension Folder (unpacked)
              </button>
            </>
          ) : (
            <button
              type="button"
              className="provider-auth-button"
              onClick={() => {
                void handleOpenExtensionFolder();
              }}
            >
              <FolderOpen size={13} />
              Open Extension Folder
            </button>
          )}
          <button
            type="button"
            className="provider-auth-button"
            disabled={installState === 'installing'}
            onClick={() => {
              void handleInstallNativeHost();
            }}
          >
            <Plug size={13} />
            {installState === 'installing'
              ? 'Repairing…'
              : chromeStatus?.nativeHostInstalled
                ? 'Repair Native Host'
                : 'Install Native Host'}
          </button>
          <button
            type="button"
            className="provider-auth-button"
            disabled={refreshingChromeStatus}
            onClick={() => {
              void refreshChromeStatus();
            }}
          >
            <RefreshCw size={13} className={refreshingChromeStatus ? 'animate-spin' : ''} />
            {refreshingChromeStatus ? 'Checking…' : 'Refresh'}
          </button>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-label">
          <div className="setting-label-title">Open the browser panel when an agent uses it</div>
          <div className="setting-label-desc">
            Durango Code&apos;s built-in browser runs beside the chat. When an agent of the thread on screen opens a tab,
            the panel opens so you can watch it and take over.
          </div>
        </div>
        <div className="setting-row-actions">
          <label className="provider-toggle">
            <input
              type="checkbox"
              checked={browserSettings.autoOpenPanel}
              onChange={(event) => setBrowserSettings({ autoOpenPanel: event.target.checked })}
            />
            <span />
          </label>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-label">
          <div className="setting-label-title">Ask before downloading files</div>
          <div className="setting-label-desc">
            When a page in the built-in browser starts a download, it waits in the panel until you click Save or
            Cancel. Turn off to save downloads straight to Durango Code&apos;s browser downloads folder.
          </div>
        </div>
        <div className="setting-row-actions">
          <label className="provider-toggle">
            <input
              type="checkbox"
              checked={browserSettings.askBeforeDownload}
              onChange={(event) => setBrowserSettings({ askBeforeDownload: event.target.checked })}
            />
            <span />
          </label>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-label">
          <div className="setting-label-title">Clear browsing data</div>
          <div className="setting-label-desc">
            Signs the built-in browser out of every site: removes its cookies, storage and cache. Your Chrome is not
            affected.
          </div>
        </div>
        <div className="setting-row-actions">
          <button
            type="button"
            className="provider-auth-button"
            disabled={clearState === 'clearing'}
            onClick={async () => {
              setClearState('clearing');
              const result = await window.orion?.browser?.clearData();
              setClearState(result?.ok ? 'cleared' : 'failed');
            }}
          >
            {clearState === 'clearing'
              ? 'Clearing…'
              : clearState === 'cleared'
                ? 'Cleared'
                : clearState === 'failed'
                  ? 'Try again'
                  : 'Clear data'}
          </button>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-label">
          <div className="setting-label-title">Claude</div>
          <div className="setting-label-desc">
            Choose your signed-in Chrome via the Durango Chrome Extension or Claude in Chrome (--chrome) alongside the
            built-in browser, built-in only, or off.
          </div>
        </div>
        <div className="setting-row-actions">
          <SelectMenu
            label="Claude browser"
            value={claudeBrowserMode(providerSettings.claude?.options, Boolean(chromeStatus?.connected))}
            options={[
              { value: 'durango-chrome', label: 'Your Chrome (Durango Extension) + Built-in' },
              { value: 'chrome', label: 'Your Chrome (Claude --chrome) + Built-in' },
              { value: 'builtin', label: 'Built-in only' },
              { value: 'off', label: 'Off' },
            ]}
            onChange={(value) =>
              setProviderOptions('claude', {
                browser: value as ProviderBrowserMode,
                chrome: value === 'chrome',
              })
            }
          />
        </div>
      </div>

      {UNIVERSAL_PROVIDERS.map((providerId) => {
        const label = agentProviders.find((provider) => provider.id === providerId)?.label ?? providerId;
        const value = providerBrowserMode(providerSettings[providerId]?.options, Boolean(chromeStatus?.connected));
        return (
          <div className="setting-row" key={providerId}>
            <div className="setting-label">
              <div className="setting-label-title">{label}</div>
            </div>
            <div className="setting-row-actions">
              <SelectMenu
                label={`${label} browser`}
                value={value}
                options={[
                  { value: 'durango-chrome', label: 'Your Chrome (Durango Extension) + Built-in' },
                  { value: 'builtin', label: 'Built-in only' },
                  { value: 'off', label: 'Off' },
                ]}
                onChange={(next) => setProviderOptions(providerId, { browser: next as ProviderBrowserMode })}
              />
            </div>
          </div>
        );
      })}

      <div className="setting-row setting-row-stacked">
        <div className="flex w-full items-start justify-between gap-3">
          <div className="setting-label">
            <div className="setting-label-title flex items-center gap-1.5">
              <BookMarked size={14} className="opacity-80" />
              <span>Saved Playbooks</span>
            </div>
            <div className="setting-label-desc">
              Reusable browser flows saved by <code>browser_run</code> or recorded in the Chrome extension. Secrets and
              passwords are never stored.
              {playbookError && (
                <>
                  <br />
                  <span className="text-red-400">{playbookError}</span>
                </>
              )}
            </div>
          </div>
          <div className="setting-row-actions shrink-0 gap-2">
            <span className="provider-status-chip">
              {playbooks.length} {playbooks.length === 1 ? 'playbook' : 'playbooks'}
            </span>
            {playbooks.length > 0 && (
              <button
                type="button"
                className="provider-auth-button"
                aria-expanded={playbooksExpanded}
                onClick={() => setPlaybooksExpanded((prev) => !prev)}
              >
                {playbooksExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                {playbooksExpanded ? 'Hide' : 'Show'}
              </button>
            )}
          </div>
        </div>

        {playbooks.length === 0 ? (
          <div className="mt-2 w-full rounded-lg border border-dashed border-white/10 bg-white/[0.02] px-3 py-2.5 text-xs text-zinc-400">
            No saved playbooks yet. Use <code>browser_run</code> with <code>save_playbook</code> or click{' '}
            <strong>Record Flow</strong> in the Chrome extension.
          </div>
        ) : playbooksExpanded ? (
          <div className="mt-2 flex w-full flex-col gap-1.5">
            {playbooks.map((pb) => {
              const host = originHostLabel(pb.origin);
              const isDeleting = deletingPlaybookId === pb.id;
              return (
                <div
                  key={pb.id}
                  className="flex items-center justify-between gap-3 rounded-lg border border-white/10 bg-white/[0.025] px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-zinc-100">{pb.name}</span>
                      <span className="rounded bg-white/[0.07] px-1.5 py-0.5 text-[11px] text-zinc-300">{host}</span>
                      <span className="text-[11px] text-zinc-400">
                        {pb.stepCount} {pb.stepCount === 1 ? 'step' : 'steps'}
                      </span>
                      {pb.runCount > 0 && (
                        <span className="text-[11px] text-zinc-400">
                          · {pb.runCount} {pb.runCount === 1 ? 'run' : 'runs'}
                        </span>
                      )}
                      {pb.healCount > 0 && (
                        <span className="text-[11px] text-amber-300/90">
                          · {pb.healCount} healed
                        </span>
                      )}
                    </div>
                    {pb.params.length > 0 && (
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {pb.params.map((param) => (
                          <span
                            key={param}
                            className="rounded border border-blue-400/25 bg-blue-500/10 px-1.5 py-0.5 font-mono text-[10.5px] text-blue-200"
                          >
                            {`{{${param}}}`}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-red-500/25 bg-red-500/10 px-2 py-1 text-xs font-medium text-red-300 transition hover:bg-red-500/20 disabled:opacity-50"
                    disabled={isDeleting}
                    onClick={() => {
                      void handleDeletePlaybook(pb.id);
                    }}
                  >
                    <Trash2 size={12} />
                    {isDeleting ? 'Deleting…' : 'Delete'}
                  </button>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>

      <div className="setting-row setting-row-stacked">
        <div className="flex w-full items-start justify-between gap-3">
          <div className="setting-label">
            <div className="setting-label-title flex items-center gap-1.5">
              <History size={14} className="opacity-80" />
              <span>Recent Browser Runs (Audit &amp; Compile)</span>
            </div>
            <div className="setting-label-desc">
              Inspect step-by-step timings from recent <code>browser_run</code> and <code>browser_batch</code> runs and
              promote repeatable flows into zero-LLM playbooks.
              {runTimelineError && (
                <>
                  <br />
                  <span className="text-red-400">{runTimelineError}</span>
                </>
              )}
            </div>
          </div>
          <div className="setting-row-actions shrink-0 gap-2">
            <span className="provider-status-chip">
              {runTimelines.length} {runTimelines.length === 1 ? 'run' : 'runs'}
            </span>
            {runTimelines.length > 0 && (
              <button
                type="button"
                className="provider-auth-button"
                aria-expanded={runsExpanded}
                onClick={() => setRunsExpanded((prev) => !prev)}
              >
                {runsExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                {runsExpanded ? 'Hide' : 'Show'}
              </button>
            )}
          </div>
        </div>

        {runTimelines.length === 0 ? (
          <div className="mt-2 w-full rounded-lg border border-dashed border-white/10 bg-white/[0.02] px-3 py-2.5 text-xs text-zinc-400">
            No recent browser runs yet. Runs from <code>browser_run</code> and <code>browser_batch</code> appear here
            for quick audit and 1-click playbook compilation.
          </div>
        ) : runsExpanded ? (
          <div className="mt-2 flex w-full flex-col gap-1.5">
            {runTimelines.map((run) => {
              const host = run.origin ? originHostLabel(run.origin) : '';
              const isExpanded = Boolean(expandedRunIds[run.runId]);
              const isPromoting = promotingRunId === run.runId;
              const isSaved = Boolean(run.compiledPlaybookId);
              const durationLabel = formatDurationMs(run.durationMs);
              const autoResumedCount = run.autoResumed ?? 0;
              const synthCount = run.synthesizedScripts ?? 0;

              return (
                <div
                  key={run.runId}
                  className="overflow-hidden rounded-lg border border-white/10 bg-white/[0.025]"
                >
                  <div className="flex items-center justify-between gap-3 px-3 py-2">
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-start gap-2 text-left"
                      aria-expanded={isExpanded}
                      onClick={() => toggleRunExpanded(run.runId)}
                    >
                      <span className="mt-0.5 shrink-0 text-zinc-400">
                        {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium text-zinc-100">
                            {run.goal || run.kind}
                          </span>
                          {host && (
                            <span className="rounded bg-white/[0.07] px-1.5 py-0.5 text-[11px] text-zinc-300">
                              {host}
                            </span>
                          )}
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10.5px] font-medium ${runStatusBadgeClass(run.status)}`}
                          >
                            {run.status}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-400">
                          {durationLabel && (
                            <span className="inline-flex items-center gap-1 tabular-nums">
                              <Clock size={10.5} className="opacity-70" />
                              {durationLabel}
                            </span>
                          )}
                          <span className="tabular-nums">
                            · {run.steps.length} {run.steps.length === 1 ? 'step' : 'steps'}
                          </span>
                          {run.llmCalls === 0 ? (
                            <span className="rounded border border-emerald-400/25 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-emerald-300">
                              0 LLM
                            </span>
                          ) : (
                            <span className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                              {run.llmCalls} LLM
                            </span>
                          )}
                          {autoResumedCount > 0 && (
                            <span className="rounded border border-amber-400/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-200">
                              {autoResumedCount} auto-resumed
                            </span>
                          )}
                          {synthCount > 0 && (
                            <span className="rounded border border-violet-400/25 bg-violet-500/10 px-1.5 py-0.5 text-[10px] text-violet-200">
                              {synthCount} REPL synth
                            </span>
                          )}
                        </div>
                      </div>
                    </button>

                    <div className="shrink-0">
                      {isSaved ? (
                        <span className="inline-flex items-center gap-1 rounded-md border border-emerald-400/30 bg-emerald-500/15 px-2 py-1 text-xs font-medium text-emerald-300">
                          <Check size={12} />
                          Saved
                        </span>
                      ) : run.compilable ? (
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-md border border-blue-400/30 bg-blue-500/10 px-2 py-1 text-xs font-medium text-blue-200 transition hover:bg-blue-500/20 disabled:opacity-50"
                          disabled={isPromoting}
                          onClick={() => {
                            void handlePromoteRunToPlaybook(run.runId);
                          }}
                        >
                          <Sparkles size={12} />
                          {isPromoting ? 'Saving…' : 'Save as Playbook'}
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="border-t border-white/[0.06] bg-black/20 px-3 py-2">
                      {run.error && (
                        <div className="mb-2 rounded border border-red-500/25 bg-red-500/10 px-2 py-1 text-[11px] text-red-300 break-words">
                          {run.error}
                        </div>
                      )}
                      {run.steps.length === 0 ? (
                        <div className="text-[11px] text-zinc-500">No recorded steps for this run.</div>
                      ) : (
                        <div className="flex flex-col gap-1">
                          {run.steps.map((step, idx) => {
                            const stepDuration = formatDurationMs(step.durationMs);
                            return (
                              <div
                                key={`${run.runId}-step-${step.index}-${idx}`}
                                className="flex items-start gap-2 rounded px-1.5 py-1 text-[11.5px] hover:bg-white/[0.03]"
                              >
                                <span className="w-5 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-zinc-500">
                                  {step.index + 1}.
                                </span>
                                <span
                                  className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${stepStatusDotClass(step.status)}`}
                                  title={step.status}
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="font-mono text-[11px] text-zinc-200">{step.action}</span>
                                    {step.target && (
                                      <span
                                        className="max-w-[260px] truncate text-zinc-400"
                                        title={step.target}
                                      >
                                        · {step.target}
                                      </span>
                                    )}
                                    <span className="text-[10.5px] text-zinc-500">· {step.status}</span>
                                  </div>
                                  {step.error && (
                                    <div className="mt-0.5 text-[10.5px] text-red-300/90 break-words">{step.error}</div>
                                  )}
                                </div>
                                {stepDuration && (
                                  <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-zinc-400">
                                    {stepDuration}
                                  </span>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>

      <div className="setting-row setting-row-stacked">
        <div className="flex w-full items-start justify-between gap-3">
          <div className="setting-label">
            <div className="setting-label-title flex items-center gap-1.5">
              <Ghost size={14} className="opacity-80" />
              <span>Parallel Ghost Tabs (Opt-In Domains)</span>
            </div>
            <div className="setting-label-desc">
              Public parallel tabs always work automatically. Authenticated session-cloned Ghost Tabs copy cookies from
              your signed-in Chrome into isolated parallel tabs and require explicit per-domain opt-in (for example,{' '}
              <code>dashboard.stripe.com</code> or <code>*.railway.com</code>).
              {ghostDomainError && (
                <>
                  <br />
                  <span className="text-red-400">{ghostDomainError}</span>
                </>
              )}
            </div>
          </div>
          <div className="setting-row-actions shrink-0">
            <span className="provider-status-chip">
              {ghostDomains.length} {ghostDomains.length === 1 ? 'domain' : 'domains'}
            </span>
          </div>
        </div>

        <form onSubmit={(event) => void handleAddGhostDomain(event)} className="mt-2 flex w-full items-center gap-2">
          <input
            type="text"
            value={ghostDomainInput}
            onChange={(event) => {
              setGhostDomainInput(event.target.value);
              if (ghostDomainError) setGhostDomainError(null);
            }}
            placeholder="dashboard.stripe.com or *.railway.com"
            aria-label="Allow domain for authenticated Ghost Tabs"
            className="min-w-0 flex-1 rounded-md border border-white/10 bg-white/[0.03] px-2.5 py-1.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-blue-400/50 focus:outline-none"
          />
          <button
            type="submit"
            className="provider-auth-button shrink-0"
            disabled={savingGhostDomain || !ghostDomainInput.trim()}
          >
            <Plus size={13} />
            {savingGhostDomain ? 'Allowing…' : 'Allow'}
          </button>
        </form>

        {ghostDomains.length === 0 ? (
          <div className="mt-2 w-full rounded-lg border border-dashed border-white/10 bg-white/[0.02] px-3 py-2.5 text-xs text-zinc-400">
            No opted-in domains yet. Add a domain above to allow authenticated parallel Ghost Tabs on that site.
          </div>
        ) : (
          <div className="mt-2 flex w-full flex-wrap gap-1.5">
            {ghostDomains.map((entry) => {
              const isRemoving = removingGhostDomain === entry.domain;
              return (
                <div
                  key={entry.domain}
                  className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/[0.03] py-1 pl-2.5 pr-1.5 text-xs text-zinc-200"
                >
                  <span className="font-mono text-[11.5px]">{entry.domain}</span>
                  <button
                    type="button"
                    className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[11px] text-zinc-400 transition hover:bg-red-500/15 hover:text-red-300 disabled:opacity-50"
                    disabled={isRemoving}
                    aria-label={`Remove ${entry.domain}`}
                    onClick={() => {
                      void handleRemoveGhostDomain(entry.domain);
                    }}
                  >
                    <X size={11} />
                    <span>{isRemoving ? 'Removing…' : 'Remove'}</span>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
};

export default BuiltinBrowserSettings;
