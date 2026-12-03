import React, { useEffect, useState } from 'react';
import { AlertTriangle, Hand, Play, Plus, SquareArrowOutUpRight, X } from 'lucide-react';
import {
  defaultDesktopControlSettings,
  useOrionStore,
  type DesktopControlScopeMode,
  type DesktopControlSettings,
  type DesktopControlToolLoading,
} from '../store';
import { SelectMenu } from './SelectMenu';

export type { DesktopControlScopeMode, DesktopControlSettings, DesktopControlToolLoading };
export { defaultDesktopControlSettings };

export type DesktopControlSettingsProps = {
  settings?: DesktopControlSettings;
  onChange?: (updates: Partial<DesktopControlSettings>) => void;
  supported?: boolean;
  computerUsePerms?: OrionComputerUsePermissions | null;
  computerUseBusyKind?: OrionComputerUsePermissionKind | null;
  handleRequestComputerUsePermission?: (kind: OrionComputerUsePermissionKind) => Promise<void>;
};

const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent);

/** Settings → Computer Use → Desktop Control. */
export const DesktopControlSettingsPanel: React.FC<DesktopControlSettingsProps> = ({
  settings: controlledSettings,
  onChange: controlledOnChange,
  supported: supportedProp,
  computerUsePerms = null,
  computerUseBusyKind = null,
  handleRequestComputerUsePermission,
}) => {
  const storeSettings = useOrionStore((state) => state.desktopControlSettings ?? defaultDesktopControlSettings);
  const setStoreSettings = useOrionStore((state) => state.setDesktopControlSettings);
  const settings = controlledSettings ?? storeSettings;
  const onChange = controlledOnChange ?? setStoreSettings;

  const [appDraft, setAppDraft] = useState('');
  const [status, setStatus] = useState<OrionComputerStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    void window.orion?.computerGetStatus?.().then((next) => {
      if (!cancelled && next) setStatus(next);
    });
    const unsubscribe = window.orion?.onComputerState?.((next) => setStatus(next));
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  const supported = supportedProp ?? (status ? status.supported : isMac);
  if (!supported) {
    return (
      <div className="settings-empty-panel">
        <div className="settings-panel-title">Desktop Control</div>
        <div className="settings-muted">
          Native Desktop Control is currently available in Durango Code on macOS.
        </div>
      </div>
    );
  }

  const screenRecording = computerUsePerms?.screenRecording;
  const accessibility = computerUsePerms?.accessibility;
  const missingScreenRecording = screenRecording !== undefined && screenRecording !== 'granted';
  const missingAccessibility = accessibility !== undefined && accessibility !== 'granted';
  const missingPermissions = missingScreenRecording || missingAccessibility;

  const hudAndTakeoverEnabled = settings.showHud && settings.pauseOnTakeover;

  const addAllowedApp = () => {
    const trimmed = appDraft.trim();
    if (!trimmed) return;
    const exists = settings.allowedApps.some((item) => item.toLowerCase() === trimmed.toLowerCase());
    if (!exists) {
      onChange({ allowedApps: [...settings.allowedApps, trimmed] });
    }
    setAppDraft('');
  };

  const removeAllowedApp = (appName: string) => {
    onChange({
      allowedApps: settings.allowedApps.filter((item) => item !== appName),
    });
  };

  const controlState = status?.state ?? 'idle';
  const stateLabel =
    controlState === 'paused_by_user'
      ? 'Paused — you took over'
      : controlState === 'active'
        ? status?.activeMode === 'screen'
          ? 'Active (Screen Control)'
          : 'Active (Background AX)'
        : settings.enabled
          ? 'Ready'
          : 'Off';

  return (
    <>
      <div className="setting-row">
        <div className="setting-label">
          <div className="setting-label-title flex items-center gap-2">
            <span>Allow agents to control your Mac</span>
            {settings.enabled && missingPermissions && (
              <span
                className="provider-status-chip unauthenticated inline-flex items-center gap-1"
                title="Grant Screen Recording and Accessibility permissions in System Settings."
              >
                <AlertTriangle size={11} />
                Permissions needed
              </span>
            )}
          </div>
          <div className="setting-label-desc">
            Lets agents inspect and control native macOS apps using Accessibility actions first (background, without
            moving your cursor) with automatic screen-input fallback. Requires Full access mode for actions.
          </div>
        </div>
        <div className="setting-row-actions">
          <label className="provider-toggle" title="Allow agents to control your Mac">
            <input
              type="checkbox"
              checked={settings.enabled}
              onChange={(event) => onChange({ enabled: event.target.checked })}
            />
            <span />
          </label>
        </div>
      </div>

      {settings.enabled && missingPermissions && (
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">macOS permissions required</div>
            <div className="setting-label-desc">
              {missingScreenRecording && missingAccessibility
                ? 'Screen Recording and Accessibility are not granted yet. Grant both so agents can see windows and act on controls.'
                : missingScreenRecording
                  ? 'Screen Recording is not granted yet. Without it, macOS hides other apps’ window contents.'
                  : 'Accessibility is not granted yet. Without it, agents cannot read app controls or perform background AX actions.'}
            </div>
          </div>
          {handleRequestComputerUsePermission && (
            <div className="setting-row-actions">
              {missingScreenRecording && (
                <button
                  type="button"
                  className="provider-auth-button"
                  disabled={computerUseBusyKind !== null}
                  onClick={() => void handleRequestComputerUsePermission('screen-recording')}
                >
                  <SquareArrowOutUpRight size={13} />
                  {computerUseBusyKind === 'screen-recording' ? 'Requesting…' : 'Screen Recording'}
                </button>
              )}
              {missingAccessibility && (
                <button
                  type="button"
                  className="provider-auth-button"
                  disabled={computerUseBusyKind !== null}
                  onClick={() => void handleRequestComputerUsePermission('accessibility')}
                >
                  <SquareArrowOutUpRight size={13} />
                  {computerUseBusyKind === 'accessibility' ? 'Requesting…' : 'Accessibility'}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <div className="setting-row">
        <div className="setting-label">
          <div className="setting-label-title">App access scope</div>
          <div className="setting-label-desc">
            Choose whether agents can control any app on your Mac or only apps you explicitly allow below.
          </div>
        </div>
        <div className="setting-row-actions">
          <SelectMenu
            label="Desktop Control app scope"
            value={settings.scopeMode}
            disabled={!settings.enabled}
            options={[
              { value: 'all', label: 'Full desktop', hint: 'Any visible app on your Mac' },
              { value: 'allowed-apps', label: 'Allowed apps only', hint: 'Restrict actions to your allowlist' },
            ]}
            onChange={(value) => onChange({ scopeMode: value as DesktopControlScopeMode })}
          />
        </div>
      </div>

      {settings.scopeMode === 'allowed-apps' && (
        <div className="setting-row setting-row-stacked">
          <div className="setting-label">
            <div className="setting-label-title">Allowed apps</div>
            <div className="setting-label-desc">
              Enter app names (e.g. Safari, Figma, Finder) or macOS bundle IDs (e.g. com.apple.Notes). Mutating actions
              targeting any other app are blocked.
            </div>
          </div>
          <div className="flex w-full flex-col gap-2">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={appDraft}
                disabled={!settings.enabled}
                placeholder="Add app name or bundle ID (e.g. Safari or com.apple.Notes)"
                onChange={(event) => setAppDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    addAllowedApp();
                  }
                }}
                className="h-[34px] min-w-0 flex-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none disabled:opacity-45"
              />
              <button
                type="button"
                className="provider-auth-button"
                disabled={!settings.enabled || !appDraft.trim()}
                onClick={addAllowedApp}
              >
                <Plus size={13} />
                Add
              </button>
            </div>
            {settings.allowedApps.length === 0 ? (
              <div className="text-[11.5px] text-[var(--text-muted)]">
                No allowed apps added yet — agents cannot control any app until at least one is listed.
              </div>
            ) : (
              <div className="flex flex-wrap gap-1.5" role="list" aria-label="Allowed apps">
                {settings.allowedApps.map((appName) => (
                  <span
                    key={appName}
                    role="listitem"
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-primary)]"
                  >
                    <span>{appName}</span>
                    <button
                      type="button"
                      disabled={!settings.enabled}
                      aria-label={`Remove ${appName}`}
                      onClick={() => removeAllowedApp(appName)}
                      className="inline-flex items-center justify-center rounded-full p-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45"
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="setting-row">
        <div className="setting-label">
          <div className="setting-label-title">Show floating control pill &amp; pause when you move the mouse or press Esc</div>
          <div className="setting-label-desc">
            Displays a non-intrusive status pill at the top of your screen while an agent is acting and immediately
            pauses control if you press Escape, move the mouse, or click Take Over.
          </div>
        </div>
        <div className="setting-row-actions">
          <label className="provider-toggle" title="Show floating control pill and pause on user takeover">
            <input
              type="checkbox"
              checked={hudAndTakeoverEnabled}
              disabled={!settings.enabled}
              onChange={(event) =>
                onChange({
                  showHud: event.target.checked,
                  pauseOnTakeover: event.target.checked,
                })
              }
            />
            <span />
          </label>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-label">
          <div className="setting-label-title">Tool loading</div>
          <div className="setting-label-desc">
            Load Desktop Control tools automatically into agent sessions when enabled, or keep them compact until an
            agent loads them with load_tools.
          </div>
        </div>
        <div className="setting-row-actions">
          <SelectMenu
            label="Desktop Control tool loading"
            value={settings.toolLoading}
            disabled={!settings.enabled}
            options={[
              { value: 'auto', label: 'Auto when enabled', hint: 'Available immediately in every thread' },
              { value: 'on-demand', label: 'On-demand via load_tools', hint: 'Saves prompt tokens until needed' },
            ]}
            onChange={(value) => onChange({ toolLoading: value as DesktopControlToolLoading })}
          />
        </div>
      </div>

      {settings.enabled && (
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">Runtime status</div>
            <div className="setting-label-desc">
              {stateLabel}
              {status?.lastAction ? ` · ${status.lastAction}` : ''}.
            </div>
          </div>
          <div className="setting-row-actions">
            <span
              className={`provider-status-chip ${
                controlState === 'paused_by_user'
                  ? 'unauthenticated'
                  : controlState === 'active'
                    ? 'authenticated'
                    : ''
              }`}
            >
              {controlState === 'paused_by_user' ? 'Paused' : controlState === 'active' ? 'Active' : 'Idle'}
            </span>
            {controlState === 'paused_by_user' ? (
              <button
                type="button"
                className="provider-auth-button"
                onClick={() => void window.orion?.computerResume?.().then((next) => next && setStatus(next))}
              >
                <Play size={13} />
                Resume
              </button>
            ) : (
              <button
                type="button"
                className="provider-auth-button"
                disabled={controlState !== 'active'}
                onClick={() => void window.orion?.computerTakeOver?.().then((next) => next && setStatus(next))}
              >
                <Hand size={13} />
                Take Over
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
};

export default DesktopControlSettingsPanel;
