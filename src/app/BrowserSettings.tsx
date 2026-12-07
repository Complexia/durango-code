import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { BookMarked, ChevronDown, ChevronRight, FolderOpen, Ghost, Plug, Plus, Trash2, X } from 'lucide-react';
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
  const [installState, setInstallState] = useState<'idle' | 'installing' | 'installed' | 'failed'>('idle');
  const [installError, setInstallError] = useState<string | null>(null);
  const [playbooks, setPlaybooks] = useState<OrionBrowserPlaybookSummary[]>([]);
  const [playbooksExpanded, setPlaybooksExpanded] = useState(true);
  const [deletingPlaybookId, setDeletingPlaybookId] = useState<string | null>(null);
  const [playbookError, setPlaybookError] = useState<string | null>(null);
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

  const originHostLabel = (origin: string) => {
    try {
      return new URL(origin).host;
    } catch {
      return origin.replace(/^https?:\/\//, '');
    }
  };

  useEffect(() => {
    let active = true;
    const loadStatus = async () => {
      try {
        const status = await window.orion?.browser?.chromeStatus?.();
        if (active && status) setChromeStatus(status);
      } catch {}
    };
    void loadStatus();
    const unsubscribe = window.orion?.onBrowserChromeState?.((bridgeState) => {
      setChromeStatus((prev) =>
        prev
          ? {
              ...prev,
              connected: bridgeState.connected,
              tabCount: bridgeState.tabCount,
              agentTabCount: bridgeState.agentTabCount,
              sharedTabCount: bridgeState.sharedTabCount,
            }
          : prev
      );
    });
    return () => {
      active = false;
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

  const statusChipLabel = chromeStatus?.connected
    ? `Connected · ${chromeStatus.tabCount} tab${chromeStatus.tabCount === 1 ? '' : 's'}`
    : chromeStatus?.nativeHostInstalled
      ? 'Native host installed — waiting for Chrome'
      : 'Not set up';

  const statusChipClass = chromeStatus?.connected
    ? 'authenticated'
    : chromeStatus?.nativeHostInstalled
      ? ''
      : 'unauthenticated';

  return (
    <>
      <div className="setting-row setting-row-stacked">
        <div className="setting-label">
          <div className="setting-label-title">Durango Chrome Extension (all models)</div>
          <div className="setting-label-desc">
            Lets every model (Claude, Codex, Antigravity, Grok, Kimi, OpenCode, fx, Muse) use your signed-in Chrome
            through the unified <code>browser_*</code> tools — with isolated &ldquo;Durango&rdquo; tab groups, 1-click
            Take over / Hand back, and read-only protection on your existing tabs until you share one.
            <br />
            Setup: click <strong>Install Native Host</strong>, open <code>chrome://extensions</code> with Developer
            mode on, click <strong>Open Extension Folder</strong>, and drag the revealed folder onto the page (or click{' '}
            <strong>Load unpacked</strong> and select it).
            {installError && (
              <>
                <br />
                <span className="text-red-400">{installError}</span>
              </>
            )}
          </div>
        </div>
        <div className="setting-row-actions flex-wrap gap-2">
          <span className={`provider-status-chip ${statusChipClass}`}>{statusChipLabel}</span>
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
              ? 'Installing…'
              : chromeStatus?.nativeHostInstalled
                ? 'Reinstall Native Host'
                : 'Install Native Host'}
          </button>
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
