import { useEffect, useState } from 'react';
import { FolderOpen, Plus, RefreshCw, X } from 'lucide-react';
import { toast } from 'sonner';
import type { ProviderRuntimeOptions } from '../store';
import type { AntigravityAuthMethod, AntigravityPlanTier } from './appTypes';
import { SelectMenu } from './SelectMenu';

export type AntigravityPanelInfo = {
  ok: boolean;
  planTier: AntigravityPlanTier | null;
  authMethods: AntigravityAuthMethod[];
  supportsLogout: boolean;
  error?: string | null;
  loading?: boolean;
};

type AntigravityProviderPanelProps = {
  options: ProviderRuntimeOptions;
  setOptions: (patch: Partial<ProviderRuntimeOptions>) => void;
  enabled: boolean;
  installed: boolean;
  authenticated: boolean;
  info: AntigravityPanelInfo | null;
  authenticating: boolean;
  onAuthenticate: (methodId?: string) => Promise<void>;
  onRefreshStatus: () => Promise<void>;
  onRefreshInfo: (force?: boolean) => Promise<void>;
};

const ANTIGRAVITY_AUTO_COMPACT_MAX = 10_000_000;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const POSITIVE_DECIMAL_PATTERN = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

const isSafeHttpsUrl = (value: string | null | undefined): value is string => {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

const validateAgentInput = (raw: string): { ok: true; value: string } | { ok: false; error: string } => {
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    return { ok: false, error: 'Agent name cannot contain control characters.' };
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('-')) {
    return { ok: false, error: 'Agent name cannot start with "-".' };
  }
  return { ok: true, value: trimmed };
};

const validateDirectoryInput = (raw: string): { ok: true; value: string } | { ok: false; error: string } => {
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    return { ok: false, error: 'Directory path cannot contain control characters.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter a directory path.' };
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, error: 'Directory path cannot start with "-".' };
  }
  return { ok: true, value: trimmed };
};

const validateAutoCompactInput = (
  raw: string
): { ok: true; value: number | null } | { ok: false; error: string } => {
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    return { ok: false, error: 'Threshold cannot contain control characters.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!POSITIVE_DECIMAL_PATTERN.test(trimmed)) {
    return { ok: false, error: 'Enter a positive number (e.g. 0.8 or 120000).' };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > ANTIGRAVITY_AUTO_COMPACT_MAX) {
    return {
      ok: false,
      error: `Enter a number greater than 0 and at most ${ANTIGRAVITY_AUTO_COMPACT_MAX.toLocaleString('en-US')}.`,
    };
  }
  return { ok: true, value: parsed };
};

export const AntigravityProviderPanel = ({
  options,
  setOptions,
  enabled,
  installed,
  authenticated,
  info,
  authenticating,
  onAuthenticate,
  onRefreshStatus,
  onRefreshInfo,
}: AntigravityProviderPanelProps) => {
  const planTier = enabled && authenticated ? (info?.planTier ?? null) : null;
  const authMethods = info?.authMethods ?? [];
  const supportsLogout = Boolean(info?.supportsLogout);
  const infoError = info && info.ok === false ? (info.error || 'Could not load Antigravity ACP details.') : null;
  const infoLoading = Boolean(info?.loading);

  const [selectedMethodId, setSelectedMethodId] = useState<string>(authMethods[0]?.id ?? 'oauth-personal');
  const [loggingOut, setLoggingOut] = useState(false);

  const [agentDraft, setAgentDraft] = useState<string>(
    typeof options.antigravityAgent === 'string' ? options.antigravityAgent : ''
  );
  const [agentError, setAgentError] = useState<string | null>(null);

  const [dirDraft, setDirDraft] = useState('');
  const [dirError, setDirError] = useState<string | null>(null);

  const [autoCompactDraft, setAutoCompactDraft] = useState<string>(
    typeof options.antigravityAutoCompactOverride === 'number' && Number.isFinite(options.antigravityAutoCompactOverride)
      ? String(options.antigravityAutoCompactOverride)
      : ''
  );
  const [autoCompactError, setAutoCompactError] = useState<string | null>(null);

  useEffect(() => {
    if (authMethods.length === 0) {
      setSelectedMethodId('');
      return;
    }
    setSelectedMethodId((current) =>
      authMethods.some((method) => method.id === current) ? current : authMethods[0].id
    );
  }, [authMethods]);

  useEffect(() => {
    const persisted = typeof options.antigravityAgent === 'string' ? options.antigravityAgent : '';
    setAgentDraft((current) => (validateAgentInput(current).ok ? persisted : current));
  }, [options.antigravityAgent]);

  useEffect(() => {
    const persisted =
      typeof options.antigravityAutoCompactOverride === 'number' &&
      Number.isFinite(options.antigravityAutoCompactOverride)
        ? String(options.antigravityAutoCompactOverride)
        : '';
    setAutoCompactDraft((current) => (validateAutoCompactInput(current).ok ? persisted : current));
  }, [options.antigravityAutoCompactOverride]);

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
        toast.success('Signed out of Antigravity');
        await Promise.all([onRefreshStatus(), onRefreshInfo(true)]);
      } else {
        toast.error(result.error ?? 'Could not sign out of Antigravity');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not sign out of Antigravity');
    } finally {
      setLoggingOut(false);
    }
  };

  const handleAgentChange = (raw: string) => {
    setAgentDraft(raw);
    const checked = validateAgentInput(raw);
    if (!checked.ok) {
      setAgentError(checked.error);
      return;
    }
    setAgentError(null);
    setOptions({ antigravityAgent: checked.value });
  };

  const addDirectory = (rawPath: string) => {
    const checked = validateDirectoryInput(rawPath);
    if (!checked.ok) {
      setDirError(checked.error);
      return;
    }
    setDirError(null);
    if (additionalDirs.includes(checked.value)) {
      setDirDraft('');
      return;
    }
    setOptions({ antigravityAdditionalDirectories: [...additionalDirs, checked.value] });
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
    const checked = validateAutoCompactInput(raw);
    if (!checked.ok) {
      setAutoCompactError(checked.error);
      return;
    }
    setAutoCompactError(null);
    setOptions({ antigravityAutoCompactOverride: checked.value });
  };

  const upgradeUri = isSafeHttpsUrl(planTier?.upgradeUri) ? planTier.upgradeUri : null;

  return (
    <>
      {enabled && installed && (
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

          {infoError && (
            <div className="provider-option">
              <span className="provider-option-text">
                <span className="provider-option-label">Antigravity ACP status</span>
                <span className="provider-option-description text-[var(--danger)]">{infoError}</span>
              </span>
              <button
                type="button"
                className="provider-auth-button compact"
                disabled={infoLoading}
                onClick={() => void onRefreshInfo(true)}
              >
                <RefreshCw size={12} className={infoLoading ? 'spinning' : ''} />
                Retry
              </button>
            </div>
          )}

          {(authMethods.length > 0 || (authenticated && supportsLogout) || (info?.ok && authMethods.length === 0)) && (
            <div className="provider-option">
              <span className="provider-option-text">
                <span className="provider-option-label">Authentication</span>
                <span className="provider-option-description">
                  {activeMethod?.description ||
                    (info?.ok && authMethods.length === 0
                      ? 'This Antigravity installation advertised no ACP authentication methods.'
                      : 'Sign in with an Antigravity ACP authentication method or sign out of the active session.')}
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
          aria-invalid={agentError ? true : undefined}
          value={agentDraft}
          onChange={(event) => handleAgentChange(event.target.value)}
        />
        {agentError && (
          <span className="text-[11.5px] text-[var(--danger)]" role="alert">
            {agentError}
          </span>
        )}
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
            aria-invalid={dirError ? true : undefined}
            value={dirDraft}
            onChange={(event) => {
              setDirDraft(event.target.value);
              if (dirError) setDirError(null);
            }}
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
        {dirError && (
          <span className="text-[11.5px] text-[var(--danger)]" role="alert">
            {dirError}
          </span>
        )}
      </div>

      <div className="provider-option column">
        <span className="provider-option-text">
          <span className="provider-option-label">Auto-compact threshold</span>
          <span className="provider-option-description">
            Optional numeric override for `AGY_CLI_AUTO_COMPACT_OVERRIDE`. Leave blank to use Antigravity&apos;s default.
          </span>
        </span>
        <input
          type="text"
          inputMode="decimal"
          className="provider-option-input"
          placeholder="Default"
          aria-invalid={autoCompactError ? true : undefined}
          value={autoCompactDraft}
          onChange={(event) => handleAutoCompactChange(event.target.value)}
        />
        {autoCompactError && (
          <span className="text-[11.5px] text-[var(--danger)]" role="alert">
            {autoCompactError}
          </span>
        )}
      </div>
    </>
  );
};
