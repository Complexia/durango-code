import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Loader2 } from 'lucide-react';

export type ProviderUpdatePromptState = {
  providerId: string;
  currentVersion?: string | null;
  latestVersion?: string | null;
  updating?: boolean;
  error?: string;
};

// Shown when a provider CLI is too old, or too broken, to start its sign-in.
export const ProviderUpdatePrompt: React.FC<{
  prompt: ProviderUpdatePromptState;
  providerLabel: string;
  progressMessage?: string | null;
  onUpdate: () => void;
  /** Closes the prompt, or stops the update while one is running. */
  onCancel: () => void;
}> = ({ prompt, providerLabel, progressMessage, onUpdate, onCancel }) => {
  const { currentVersion, latestVersion, updating = false, error } = prompt;
  const updateRef = useRef<HTMLButtonElement>(null);

  useEffect(() => updateRef.current?.focus(), []);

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

  const content = (
    <div className="modal-backdrop" role="presentation">
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="provider-update-title"
        data-testid="provider-update-dialog"
      >
        <h2 id="provider-update-title" className="modal-title">
          Update {providerLabel} to sign in
        </h2>
        <p className="modal-subtitle">
          {currentVersion
            ? `Version ${currentVersion} can’t sign in from Durango Code.`
            : `The installed ${providerLabel} doesn’t run on this computer. A newer version should fix that.`}
          {latestVersion ? ` The latest is ${latestVersion}.` : ''}
        </p>
        {updating && (
          <div role="status" className="mb-4 flex min-w-0 items-center gap-2 text-[12.5px] text-[var(--text-secondary)]">
            <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden />
            <span className="truncate">{progressMessage || `Updating ${providerLabel}…`}</span>
          </div>
        )}
        {error && !updating && (
          <p className="m-0 mb-4 max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-[12.5px] leading-[1.55] text-[var(--danger)]" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" className="btn secondary" onClick={onCancel}>
            {updating ? 'Stop update' : 'Cancel'}
          </button>
          <button
            ref={updateRef}
            type="button"
            className="btn"
            data-testid="provider-update-confirm"
            disabled={updating}
            onClick={onUpdate}
          >
            {updating ? 'Updating…' : error ? 'Try again' : 'Update and sign in'}
          </button>
        </div>
      </div>
    </div>
  );

  // Onboarding is portaled to the body too; mounting after it keeps this on top.
  return typeof document !== 'undefined' && document.body ? createPortal(content, document.body) : content;
};
