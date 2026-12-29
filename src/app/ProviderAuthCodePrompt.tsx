import React, { useCallback, useEffect, useState } from 'react';
import { Check, Copy, ExternalLink, Terminal } from 'lucide-react';
import type { ProviderAuthProgressEvent } from './appTypes';

const STATUS_LABELS: Record<ProviderAuthProgressEvent['status'], string> = {
  starting: 'Starting sign-in…',
  updating: 'Updating before sign-in…',
  waiting_for_browser: 'Open Google sign-in in your browser',
  waiting_for_code: 'Waiting for verification code',
  authenticating: 'Verifying authorization code…',
  authenticated: 'Signed in',
  cancelled: 'Sign-in cancelled',
  failed: 'Sign-in failed',
};

const STEP_INDEX: Record<ProviderAuthProgressEvent['status'], number> = {
  starting: 0,
  updating: 0,
  waiting_for_browser: 1,
  waiting_for_code: 1,
  authenticating: 2,
  authenticated: 3,
  cancelled: -1,
  failed: -1,
};

// Finishes a provider sign-in whose browser step ends on a page showing a
// code (Antigravity: `agy acp --login` / ACP `terminal-login`). Works smoothly
// both locally (one-click Open in Browser + Copy URL) and on headless or paired
// remote Linux hosts over SSH (Copy URL + structured sign-in status + paste
// verification code). Raw terminal output is never rendered here.
export const ProviderAuthCodePrompt: React.FC<{
  providerId: string;
  providerLabel: string;
  attemptId?: string;
  url: string;
  headless?: boolean;
  noDisplay?: boolean;
  ssh?: boolean;
  onDone: (signedIn: boolean) => void;
}> = ({
  providerId,
  providerLabel,
  attemptId,
  url,
  headless = false,
  noDisplay = false,
  ssh = false,
  onDone,
}) => {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<ProviderAuthProgressEvent['status']>('waiting_for_code');
  const [statusMessage, setStatusMessage] = useState<string>(STATUS_LABELS.waiting_for_code);

  const isTerminalState =
    authStatus === 'cancelled' || authStatus === 'failed' || authStatus === 'authenticated';

  const cancel = useCallback(() => {
    if (busy) return;
    if (!isTerminalState) {
      void window.orion
        ?.cancelProviderAuth?.(attemptId ? { providerId, attemptId } : providerId)
        .catch(() => {});
    }
    onDone(false);
  }, [attemptId, busy, isTerminalState, onDone, providerId]);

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
      if (attemptId && event.attemptId && event.attemptId !== attemptId) return;
      setAuthStatus(event.status);
      setStatusMessage(event.message || STATUS_LABELS[event.status] || STATUS_LABELS.waiting_for_code);
      if (event.status === 'failed') {
        if (event.error) setError(event.error);
      } else if (event.status === 'cancelled') {
        setError(null);
        if (event.superseded) {
          onDone(false);
        }
      } else if (event.status === 'authenticated') {
        onDone(true);
      }
    });
    return () => unsubscribe?.();
  }, [attemptId, onDone, providerId]);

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
    if (!value || busy || isTerminalState || !window.orion?.submitProviderAuthCode) return;
    setBusy(true);
    setError(null);
    try {
      const result = await window.orion.submitProviderAuthCode({
        providerId,
        ...(attemptId ? { attemptId } : {}),
        code: value,
      });
      if (result.ok) {
        onDone(true);
        return;
      }
      if (result.stale) {
        setAuthStatus('cancelled');
        setStatusMessage(STATUS_LABELS.cancelled);
      }
      setError(result.error ?? 'The sign-in did not finish.');
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : 'The sign-in did not finish.');
    } finally {
      setBusy(false);
    }
  };

  const activeStep = STEP_INDEX[authStatus];
  const steps = ['Sign-in started', 'Paste code', 'Verify'];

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

        <div
          className="mb-3 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-base)]/70 px-2.5 py-2"
          data-testid="provider-auth-status"
          role="status"
        >
          <div className="flex items-center justify-between gap-2 text-[11.5px]">
            <span className="font-medium text-[var(--text-primary)]">{STATUS_LABELS[authStatus]}</span>
            <span className="text-[11px] text-[var(--text-muted)]">{statusMessage}</span>
          </div>
          <div className="mt-1.5 flex items-center gap-1.5" aria-hidden="true">
            {steps.map((label, index) => {
              const reached = activeStep >= index;
              return (
                <div key={label} className="flex flex-1 flex-col gap-1">
                  <div
                    className={`h-1 rounded-full transition-colors ${
                      authStatus === 'failed'
                        ? 'bg-[var(--danger)]/50'
                        : authStatus === 'cancelled'
                          ? 'bg-[var(--border-default)]'
                          : reached
                            ? 'bg-[var(--accent)]'
                            : 'bg-[var(--border-subtle)]'
                    }`}
                  />
                  <span className="text-[10px] text-[var(--text-muted)]">{label}</span>
                </div>
              );
            })}
          </div>
        </div>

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
          className="mb-1 w-full rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-base)] px-3 py-2 font-[family-name:var(--font-mono)] text-[13px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] disabled:opacity-50"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          placeholder="Paste verification code or redirect URL"
          aria-label="Verification code"
          spellCheck={false}
          autoComplete="off"
          autoFocus
          disabled={busy || isTerminalState}
        />

        {error && (
          <p className="mt-2 text-[12px] text-[var(--danger)]" role="alert">
            {error}
          </p>
        )}

        <div className="modal-actions">
          <button type="button" className="btn secondary" onClick={cancel} disabled={busy}>
            {isTerminalState ? 'Close' : 'Cancel'}
          </button>
          <button type="submit" className="btn" disabled={busy || isTerminalState || !code.trim()}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </div>
      </form>
    </div>
  );
};
