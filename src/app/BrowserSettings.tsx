import { useEffect, useState } from 'react';
import { FolderOpen, Plug } from 'lucide-react';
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
    </>
  );
};

export default BuiltinBrowserSettings;
