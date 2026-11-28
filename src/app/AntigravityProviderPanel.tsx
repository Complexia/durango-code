import { useCallback, useEffect, useRef, useState } from 'react';
import { FolderOpen, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import type { ProviderRuntimeOptions } from '../store';
import type { AntigravityAuthMethod, AntigravityPlanTier } from './appTypes';
import { SelectMenu } from './SelectMenu';
import { createFocusCooldown } from './focusCooldown';

type AntigravityProviderPanelProps = {
  options: ProviderRuntimeOptions;
  setOptions: (patch: Partial<ProviderRuntimeOptions>) => void;
  installed: boolean;
  authenticated: boolean;
  initialPlanTier?: AntigravityPlanTier | null;
  initialAuthMethods?: AntigravityAuthMethod[];
  initialSupportsLogout?: boolean;
  authenticating: boolean;
  onAuthenticate: (methodId?: string) => Promise<void>;
  onRefreshStatus: () => Promise<void>;
};

const isSafeHttpsUrl = (value: string | null | undefined): value is string => {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

export const AntigravityProviderPanel = ({
  options,
  setOptions,
  installed,
  authenticated,
  initialPlanTier = null,
  initialAuthMethods = [],
  initialSupportsLogout = false,
  authenticating,
  onAuthenticate,
  onRefreshStatus,
}: AntigravityProviderPanelProps) => {
  const [planTier, setPlanTier] = useState<AntigravityPlanTier | null>(initialPlanTier);
  const [authMethods, setAuthMethods] = useState<AntigravityAuthMethod[]>(initialAuthMethods);
  const [supportsLogout, setSupportsLogout] = useState<boolean>(initialSupportsLogout);
  const [selectedMethodId, setSelectedMethodId] = useState<string>(initialAuthMethods[0]?.id ?? 'oauth-personal');
  const [loggingOut, setLoggingOut] = useState(false);
  const [dirDraft, setDirDraft] = useState('');
  const [autoCompactDraft, setAutoCompactDraft] = useState<string>(
    typeof options.antigravityAutoCompactOverride === 'number' && Number.isFinite(options.antigravityAutoCompactOverride)
      ? String(options.antigravityAutoCompactOverride)
      : ''
  );

  const focusCooldownRef = useRef(createFocusCooldown(3_000));

  useEffect(() => {
    if (initialPlanTier !== undefined) setPlanTier(initialPlanTier);
  }, [initialPlanTier]);

  useEffect(() => {
    if (initialAuthMethods.length > 0) {
      setAuthMethods(initialAuthMethods);
      setSelectedMethodId((current) =>
        initialAuthMethods.some((method) => method.id === current) ? current : initialAuthMethods[0].id
      );
    }
  }, [initialAuthMethods]);

  useEffect(() => {
    if (initialSupportsLogout) setSupportsLogout(true);
  }, [initialSupportsLogout]);

  useEffect(() => {
    setAutoCompactDraft(
      typeof options.antigravityAutoCompactOverride === 'number' &&
        Number.isFinite(options.antigravityAutoCompactOverride)
        ? String(options.antigravityAutoCompactOverride)
        : ''
    );
  }, [options.antigravityAutoCompactOverride]);

  const refreshInfo = useCallback(async (force = false) => {
    focusCooldownRef.current.mark();
    const info = await window.orion?.getAntigravityInfo?.({ force }).catch(() => null);
    if (!info) return;
    setPlanTier(info.planTier ?? null);
    if (Array.isArray(info.authMethods) && info.authMethods.length > 0) {
      setAuthMethods(info.authMethods);
      setSelectedMethodId((current) =>
        info.authMethods.some((method) => method.id === current) ? current : info.authMethods[0].id
      );
    }
    setSupportsLogout(Boolean(info.supportsLogout));
  }, []);

  useEffect(() => {
    if (!installed) return undefined;
    void refreshInfo(false);
    const unsubscribe = window.orion?.onProviderAuthenticated?.((event) => {
      if (event.providerId === 'antigravity') void refreshInfo(true);
    });
    const onFocus = () => {
      focusCooldownRef.current.trigger(() => {
        void refreshInfo(true);
      });
    };
    window.addEventListener('focus', onFocus);
    return () => {
      focusCooldownRef.current.cancel();
      unsubscribe?.();
      window.removeEventListener('focus', onFocus);
    };
  }, [installed, refreshInfo]);

  const activeMethod = authMethods.find((method) => method.id === selectedMethodId) ?? authMethods[0] ?? null;
  const additionalDirs = Array.isArray(options.antigravityAdditionalDirectories)
    ? options.antigravityAdditionalDirectories
    : [];

  const handleLogout = async () => {
    if (!window.orion?.logoutProvider || loggingOut) return;
    setLoggingOut(true);
    try {
      const result = await window.orion.logoutProvider('antigravity');
      if (result.ok) {
        setPlanTier(null);
        toast.success('Signed out of Antigravity');
        await onRefreshStatus();
      } else {
        toast.error(result.error ?? 'Could not sign out of Antigravity');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not sign out of Antigravity');
    } finally {
      setLoggingOut(false);
    }
  };

  const addDirectory = (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    if (additionalDirs.includes(trimmed)) {
      setDirDraft('');
      return;
    }
    setOptions({ antigravityAdditionalDirectories: [...additionalDirs, trimmed] });
    setDirDraft('');
  };

  const removeDirectory = (target: string) => {
    setOptions({
      antigravityAdditionalDirectories: additionalDirs.filter((dir) => dir !== target),
    });
  };

  const browseDirectory = async () => {
    const picked = await window.orion?.openDirectory?.().catch(() => null);
    if (typeof picked === 'string' && picked.trim()) {
      addDirectory(picked);
    }
  };

  const handleAutoCompactChange = (raw: string) => {
    setAutoCompactDraft(raw);
    const trimmed = raw.trim();
    if (!trimmed) {
      setOptions({ antigravityAutoCompactOverride: null });
      return;
    }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      setOptions({ antigravityAutoCompactOverride: parsed });
    }
  };

  const upgradeUri = isSafeHttpsUrl(planTier?.upgradeUri) ? planTier.upgradeUri : null;

  return (
    <>
      {installed && (planTier?.name || authMethods.length > 0 || (authenticated && supportsLogout)) && (
        <>
          {planTier?.name && (
            <div className="provider-option">
              <span className="provider-option-text">
                <span className="provider-option-label">Plan</span>
                <span className="provider-option-description">
                  Reported by Antigravity for your active sign-in.
                </span>
              </span>
              <div className="flex items-center gap-2">
                <span className="usage-pill">{planTier.name}</span>
                {upgradeUri && (
                  <button
                    type="button"
                    className="provider-auth-button compact"
                    onClick={() => void window.orion?.openExternalUrl?.(upgradeUri)}
                  >
                    Upgrade
                  </button>
                )}
              </div>
            </div>
          )}

          {(authMethods.length > 0 || (authenticated && supportsLogout)) && (
            <div className="provider-option">
              <span className="provider-option-text">
                <span className="provider-option-label">Authentication</span>
                <span className="provider-option-description">
                  {activeMethod?.description ||
                    'Sign in with an Antigravity ACP authentication method or sign out of the active session.'}
                </span>
              </span>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {authMethods.length > 0 && (
                  <>
                    <SelectMenu
                      label="Antigravity authentication method"
                      value={selectedMethodId}
                      options={authMethods.map((method) => ({
                        value: method.id,
                        label: method.name,
                      }))}
                      onChange={setSelectedMethodId}
                    />
                    <button
                      type="button"
                      className="provider-auth-button compact"
                      disabled={authenticating || loggingOut}
                      onClick={() => void onAuthenticate(selectedMethodId)}
                    >
                      {authenticating ? 'Signing in…' : authenticated ? 'Switch' : 'Sign in'}
                    </button>
                  </>
                )}
                {authenticated && supportsLogout && (
                  <button
                    type="button"
                    className="provider-auth-button compact"
                    disabled={authenticating || loggingOut}
                    onClick={() => void handleLogout()}
                  >
                    {loggingOut ? 'Signing out…' : 'Sign out'}
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      )}

      <div className="provider-option">
        <span className="provider-option-text">
          <span className="provider-option-label">Sandbox</span>
          <span className="provider-option-description">
            Run Antigravity in a sandbox with terminal restrictions enabled (`--sandbox`).
          </span>
        </span>
        <label className="provider-toggle">
          <input
            type="checkbox"
            checked={options.antigravitySandbox === true}
            onChange={(event) => setOptions({ antigravitySandbox: event.target.checked })}
          />
          <span />
        </label>
      </div>

      <div className="provider-option column">
        <span className="provider-option-text">
          <span className="provider-option-label">Agent</span>
          <span className="provider-option-description">
            Optional named Antigravity agent for ACP sessions (`--agent`). Leave blank for the default agent.
          </span>
        </span>
        <input
          type="text"
          className="provider-option-input"
          placeholder="Default agent"
          value={typeof options.antigravityAgent === 'string' ? options.antigravityAgent : ''}
          onChange={(event) => setOptions({ antigravityAgent: event.target.value })}
        />
      </div>

      <div className="provider-option column">
        <span className="provider-option-text">
          <span className="provider-option-label">Additional directories</span>
          <span className="provider-option-description">
            Extra directories granted to Antigravity workspaces (`--add-dir`).
          </span>
        </span>
        {additionalDirs.length > 0 && (
          <div className="flex flex-col gap-1.5">
            {additionalDirs.map((dir) => (
              <div
                key={dir}
                className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2.5 py-1.5"
              >
                <span className="min-w-0 truncate font-mono text-[12px] text-[var(--text-primary)]" title={dir}>
                  {dir}
                </span>
                <button
                  type="button"
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  title={`Remove ${dir}`}
                  aria-label={`Remove ${dir}`}
                  onClick={() => removeDirectory(dir)}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="flex w-full items-center gap-2">
          <input
            type="text"
            className="provider-option-input min-w-0 flex-1"
            placeholder="/path/to/directory"
            value={dirDraft}
            onChange={(event) => setDirDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                addDirectory(dirDraft);
              }
            }}
          />
          <button
            type="button"
            className="provider-auth-button compact"
            disabled={!dirDraft.trim()}
            onClick={() => addDirectory(dirDraft)}
          >
            <Plus size={12} />
            Add
          </button>
          <button
            type="button"
            className="provider-auth-button compact"
            onClick={() => void browseDirectory()}
          >
            <FolderOpen size={12} />
            Browse
          </button>
        </div>
      </div>

      <div className="provider-option column">
        <span className="provider-option-text">
          <span className="provider-option-label">Auto-compact threshold</span>
          <span className="provider-option-description">
            Optional numeric override for `AGY_CLI_AUTO_COMPACT_OVERRIDE`. Leave blank to use Antigravity&apos;s default.
          </span>
        </span>
        <input
          type="number"
          min="0"
          step="any"
          className="provider-option-input"
          placeholder="Default"
          value={autoCompactDraft}
          onChange={(event) => handleAutoCompactChange(event.target.value)}
        />
      </div>
    </>
  );
};
