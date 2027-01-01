import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, ExternalLink, Loader2 } from 'lucide-react';

export type ProviderSignInState = {
  providerId: string;
  attemptId?: string;
  starting?: boolean;
  /** The provider's sign-in page, when its CLI printed a link the app can offer. */
  url?: string;
  /** That page ends on a code the CLI accepts (Claude Code). */
  codeEntry?: boolean;
  error?: string;
};

const secondaryButton =
  'inline-flex cursor-pointer items-center gap-1.5 rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]';

// Stays up while a provider CLI waits for its browser sign-in, so there is
// always a way forward when no browser window appears.
export const ProviderSignInPrompt: React.FC<{
  signIn: ProviderSignInState;
  providerLabel: string;
  onCancel: () => void;
  onRetry: () => void;
  onUpdate?: () => void;
}> = ({ signIn, providerLabel, onCancel, onRetry, onUpdate }) => {
  const { providerId, attemptId, url, codeEntry, error } = signIn;
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const dialogRef = useRef<HTMLFormElement>(null);

  useEffect(() => dialogRef.current?.focus(), []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onCancel]);

  const copyLink = useCallback(async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCodeError('Could not copy the link.');
    }
  }, [url]);

  const submitCode = async (event: React.FormEvent) => {
    event.preventDefault();
    const value = code.trim();
    if (!value || submitting || error) return;
    setSubmitting(true);
    setCodeError(null);
    try {
      // Success closes the prompt from the sign-in progress event.
      const result = await window.orion?.submitProviderAuthCode?.({ providerId, attemptId, code: value });
      if (result && !result.ok) setCodeError(result.error ?? 'The sign-in did not finish.');
    } catch (submitError) {
      setCodeError(submitError instanceof Error ? submitError.message : 'The sign-in did not finish.');
    } finally {
      setSubmitting(false);
    }
  };

  const content = (
    <div className="modal-backdrop" role="presentation">
      <form
        ref={dialogRef}
        tabIndex={-1}
        className="modal outline-none"
        role="dialog"
        aria-modal="true"
        aria-labelledby="provider-sign-in-title"
        data-testid="provider-sign-in-dialog"
        onSubmit={submitCode}
      >
        <h2 id="provider-sign-in-title" className="modal-title">
          Sign in to {providerLabel}
        </h2>

        {signIn.starting ? (
          <div role="status" className="modal-subtitle flex items-center gap-2">
            <Loader2 size={14} className="animate-spin" aria-hidden />
            Starting browser sign-in…
          </div>
        ) : error ? (
          <p className="m-0 mb-4 mt-2 text-[12.5px] leading-[1.55] text-[var(--danger)]" role="alert">
            {error}
          </p>
        ) : (
          <>
            <p className="modal-subtitle">Complete sign-in in your browser. This closes when you’re done.</p>
            <div
              role="status"
              className="flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)]"
            >
              <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden />
              {submitting ? 'Checking your code…' : 'Waiting for your browser…'}
            </div>

            <div className="mb-4 mt-4 border-t border-[var(--border-subtle)] pt-3.5 text-[12.5px] text-[var(--text-secondary)]">
              {url ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="mr-auto">Browser didn’t open?</span>
                  <button type="button" className={secondaryButton} onClick={() => void copyLink()}>
                    {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
                    {copied ? 'Copied' : 'Copy link'}
                  </button>
                  <button
                    type="button"
                    data-testid="provider-sign-in-open"
                    className={secondaryButton}
                    onClick={() => void window.orion?.openExternalUrl?.(url)}
                  >
                    <ExternalLink size={12} aria-hidden />
                    Open sign-in page
                  </button>
                </div>
              ) : (
                <span>Browser didn’t open? Cancel and try again, or sign in from a terminal.</span>
              )}
              {codeEntry && (
                <div className="mt-3 flex items-center gap-2">
                  <input
                    className="min-w-0 flex-1 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-base)] px-2.5 py-1.5 font-[family-name:var(--font-mono)] text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] disabled:opacity-50"
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                    placeholder="If the page shows a code, paste it here"
                    aria-label="Sign-in code"
                    spellCheck={false}
                    autoComplete="off"
                    disabled={submitting}
                  />
                  <button type="submit" className="btn" disabled={submitting || !code.trim()}>
                    Submit
                  </button>
                </div>
              )}
              {codeError && (
                <p className="m-0 mt-2 text-[12px] text-[var(--danger)]" role="alert">
                  {codeError}
                </p>
              )}
            </div>
          </>
        )}

        <div className="modal-actions">
          <button type="button" className="btn secondary" onClick={onCancel}>
            {error ? 'Close' : 'Cancel'}
          </button>
          {error && onUpdate && (
            <button type="button" className="btn secondary" onClick={onUpdate}>
              Update {providerLabel}
            </button>
          )}
          {error && (
            <button type="button" className="btn" data-testid="provider-sign-in-retry" onClick={onRetry}>
              Try again
            </button>
          )}
        </div>
      </form>
    </div>
  );

  // Onboarding is portaled to the body too; mounting after it keeps this on top.
  return typeof document !== 'undefined' && document.body ? createPortal(content, document.body) : content;
};
