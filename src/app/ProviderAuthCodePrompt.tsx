import React, { useCallback, useEffect, useState } from 'react';
import { Check, Copy, ExternalLink, Terminal } from 'lucide-react';
import type { ProviderAuthProgressEvent } from './appTypes';

// Finishes a provider sign-in whose browser step ends on a page showing a
// code (Antigravity: `agy acp --login` / ACP `terminal-login`). Works smoothly
// both locally (one-click Open in Browser + Copy URL) and on headless or paired
// remote Linux hosts over SSH (Copy URL + live sanitized terminal status +
// paste verification code).
export const ProviderAuthCodePrompt: React.FC<{
  providerId: string;
  providerLabel: string;
  url: string;
  headless?: boolean;
  noDisplay?: boolean;
  ssh?: boolean;
  initialTerminalOutput?: string;
  onDone: (signedIn: boolean) => void;
}> = ({
  providerId,
  providerLabel,
  url,
  headless = false,
  noDisplay = false,
  ssh = false,
  initialTerminalOutput = '',
  onDone,
}) => {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [terminalOutput, setTerminalOutput] = useState(initialTerminalOutput);
  const [authStatus, setAuthStatus] = useState<ProviderAuthProgressEvent['status']>('awaiting-code');

  const cancel = useCallback(() => {
    if (busy) return;
    void window.orion?.cancelProviderAuth?.(providerId).catch(() => {});
    onDone(false);
  }, [busy, onDone, providerId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cancel]);

  useEffect(() => {
    const unsubscribe = window.orion?.onProviderAuthProgress?.((event) => {
      if (event.providerId !== providerId) return;
      setAuthStatus(event.status);
      if (typeof event.output === 'string' && event.output.trim()) {
        setTerminalOutput(event.output);
      }
      if (event.status === 'expired' || event.status === 'error') {
        if (event.error) setError(event.error);
      }
    });
    return () => unsubscribe?.();
  }, [providerId]);

  const copyUrl = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Could not copy the sign-in link. Select and copy it from the box above.');
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const value = code.trim();
    if (!value || busy || !window.orion?.submitProviderAuthCode) return;
    setBusy(true);
    setError(null);
    try {
      const result = await window.orion.submitProviderAuthCode({ providerId, code: value });
      if (result.ok) {
        onDone(true);
        return;
      }
      setError(result.error ?? 'The sign-in did not finish.');
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : 'The sign-in did not finish.');
    } finally {
      setBusy(false);
    }
  };

  const statusLabel =
    authStatus === 'submitting'
      ? 'Verifying code…'
      : authStatus === 'expired'
        ? 'Sign-in link expired'
        : authStatus === 'error'
          ? 'Sign-in error'
          : 'Waiting for authorization code';

  return (
    <div className="modal-backdrop" role="presentation" onClick={cancel}>
      <form
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="provider-auth-code-title"
        data-testid="provider-auth-code-dialog"
        onClick={(event) => event.stopPropagation()}
        onSubmit={submit}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 id="provider-auth-code-title" className="modal-title">
            {headless ? `Terminal Sign-In — ${providerLabel}` : `Sign in to ${providerLabel}`}
          </h2>
          {(headless || ssh || noDisplay) && (
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
              <Terminal size={11} />
              {ssh ? 'SSH / Remote' : 'Headless'}
            </span>
          )}
        </div>

        <p className="modal-subtitle">
          {headless || noDisplay
            ? 'Copy the Google sign-in link below and open it in any browser on your local machine. The final page displays a verification code: paste that code (or the landing page URL) below.'
            : 'Finish signing in with Google in your browser. The final page shows a verification code: paste it here, or paste that page’s full address.'}
        </p>

        <div className="mb-3 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-base)] p-2.5">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium uppercase tracking-[0.04em] text-[var(--text-muted)]">
              Sign-in URL
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-testid="provider-auth-copy-url"
                className="inline-flex items-center gap-1 rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                onClick={() => void copyUrl()}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                {copied ? 'Copied' : 'Copy URL'}
              </button>
              {!noDisplay && (
                <button
                  type="button"
                  data-testid="provider-auth-open-browser"
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                  onClick={() => void window.orion?.openExternalUrl?.(url)}
                >
                  <ExternalLink size={12} />
                  Open in Browser
                </button>
              )}
            </div>
          </div>
          <input
            type="text"
            readOnly
            value={url}
            aria-label="Google sign-in URL"
            onFocus={(event) => event.currentTarget.select()}
            className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 font-[family-name:var(--font-mono)] text-[11.5px] text-[var(--text-secondary)] outline-none"
          />
        </div>

        <input
          className="mb-1 w-full rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-base)] px-3 py-2 font-[family-name:var(--font-mono)] text-[13px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          placeholder="Paste verification code or redirect URL"
          aria-label="Verification code"
          spellCheck={false}
          autoComplete="off"
          autoFocus
          disabled={busy}
        />

        {terminalOutput && (
          <div className="mt-2.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-base)]/70 p-2">
            <div className="mb-1 flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1 font-medium uppercase tracking-[0.04em]">
                <Terminal size={10} />
                Terminal auth output
              </span>
              <span>{statusLabel}</span>
            </div>
            <pre className="max-h-[88px] overflow-y-auto whitespace-pre-wrap break-words font-[family-name:var(--font-mono)] text-[11px] leading-[1.45] text-[var(--text-secondary)]">
              {terminalOutput}
            </pre>
          </div>
        )}

        {error && (
          <p className="mt-2 text-[12px] text-[var(--danger)]" role="alert">
            {error}
          </p>
        )}

        <div className="modal-actions">
          <button type="button" className="btn secondary" onClick={cancel} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={busy || !code.trim()}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </div>
      </form>
    </div>
  );
};
