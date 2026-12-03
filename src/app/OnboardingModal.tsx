import React, { useEffect, useId, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, RefreshCw, Sparkles } from 'lucide-react';
import { agentProviders } from '../agentCatalog';
import type { DetectedProviderItem } from './appTypes';
import { getDetectedProviders } from './onboarding';

const orionIconUrl = './icon.png';

export type OnboardingModalProps = {
  providers: DetectedProviderItem[] | null;
  checking: boolean;
  authenticatingProviderId: string | null;
  onAuthenticateProvider: (providerId: string) => void;
  onRecheck: () => void;
  onOpenProviderSettings: () => void;
  onContinue: () => void;
};

// First-download onboarding modal: scans for supported provider CLIs on the
// user's machine, shows which ones were detected and their auth status
// (Authenticated vs Authenticate button), and lets the user continue straight
// into Durango Code defaulted to an active subscription.
export const OnboardingModal: React.FC<OnboardingModalProps> = ({
  providers,
  checking,
  authenticatingProviderId,
  onAuthenticateProvider,
  onRecheck,
  onOpenProviderSettings,
  onContinue,
}) => {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const onContinueRef = useRef(onContinue);
  onContinueRef.current = onContinue;

  const detectedProviders = useMemo(() => getDetectedProviders(providers), [providers]);
  const initialScan = providers === null;

  const providerIconById = useMemo(
    () => new Map(agentProviders.map((provider) => [provider.id, provider.icon])),
    []
  );

  useEffect(() => {
    dialogRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      // Yield keyboard handling if a higher-layer modal (such as
      // ProviderAuthCodePrompt for Antigravity sign-in) is open above us.
      const modals = document.querySelectorAll('[aria-modal="true"]');
      if (modals.length > 0 && modals[modals.length - 1] !== dialogRef.current) return;

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onContinueRef.current();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  const subtitle = initialScan
    ? 'Scanning your machine for supported providers…'
    : detectedProviders.length > 0
      ? `Detected ${detectedProviders.length} ${detectedProviders.length === 1 ? 'provider' : 'providers'} on your machine`
      : 'No supported providers detected yet';

  const content = (
    <div
      className="fixed inset-0 z-[1080] flex items-center justify-center bg-[rgb(6_6_8_/_0.68)] p-6 backdrop-blur-[6px] [-webkit-app-region:no-drag] animate-[modal-backdrop-in_160ms_var(--ease-out)_both]"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onContinue();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        data-testid="onboarding-modal"
        className="w-full max-w-[430px] overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-raised)] text-[var(--text-primary)] outline-none [box-shadow:0_24px_64px_rgb(0_0_0_/_0.65),inset_0_1px_0_rgb(255_255_255_/_0.05)] animate-[modal-in_200ms_var(--ease-out)_both]"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 pb-3.5 pt-4">
          <div className="flex min-w-0 items-center gap-3">
            <img
              src={orionIconUrl}
              alt=""
              width={26}
              height={26}
              draggable={false}
              className="h-[26px] w-[26px] shrink-0 object-contain"
            />
            <div className="min-w-0">
              <h2
                id={titleId}
                className="m-0 text-[15px] font-semibold leading-snug tracking-[-0.015em] text-[var(--text-primary)]"
              >
                Welcome to Durango Code
              </h2>
              <p
                id={descriptionId}
                className="m-0 mt-0.5 text-[12px] leading-snug text-[var(--text-muted)]"
              >
                {subtitle}
              </p>
            </div>
          </div>

          <button
            type="button"
            data-testid="onboarding-recheck"
            disabled={checking}
            title="Re-check providers"
            aria-label="Re-check providers"
            className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] border-0 bg-transparent text-[var(--text-muted)] transition-colors hover:bg-[rgb(255_255_255_/_0.06)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            onClick={onRecheck}
          >
            <RefreshCw size={13} className={checking ? 'animate-spin' : ''} aria-hidden />
          </button>
        </div>

        <div>
          {initialScan ? (
            <div
              data-testid="onboarding-loading"
              className="flex items-center gap-2.5 px-5 py-6 text-[12.5px] text-[var(--text-secondary)]"
            >
              <Loader2 size={14} className="shrink-0 animate-spin text-[var(--text-muted)]" aria-hidden />
              <span>Checking installed providers and authentication status…</span>
            </div>
          ) : detectedProviders.length > 0 ? (
            <div
              data-testid="onboarding-provider-list"
              className="max-h-[min(420px,calc(100vh-160px))] overflow-y-auto py-1.5"
            >
              {detectedProviders.map((provider) => {
                const Icon = providerIconById.get(provider.id as (typeof agentProviders)[number]['id']);
                const authenticated = provider.auth?.authenticated === true;
                const isAuthenticating = authenticatingProviderId === provider.id;

                return (
                  <div
                    key={provider.id}
                    data-testid={`onboarding-provider-${provider.id}`}
                    className="flex items-center justify-between gap-3 px-5 py-2 transition-colors hover:bg-[rgb(255_255_255_/_0.025)]"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <span className="flex h-5 w-5 shrink-0 items-center justify-center text-[var(--text-primary)]">
                        {Icon ? <Icon size={17} /> : <Sparkles size={15} />}
                      </span>
                      <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                        {provider.label}
                      </span>
                    </div>

                    <div className="shrink-0">
                      {authenticated ? (
                        <span
                          data-testid={`onboarding-provider-status-${provider.id}`}
                          className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--success)]"
                        >
                          <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)]" aria-hidden />
                          Authenticated
                        </span>
                      ) : provider.id === 'fx' ? (
                        <button
                          type="button"
                          data-testid={`onboarding-provider-auth-${provider.id}`}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[rgb(255_255_255_/_0.04)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:border-[rgb(255_255_255_/_0.2)] hover:bg-[rgb(255_255_255_/_0.08)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                          onClick={onOpenProviderSettings}
                        >
                          Set up
                        </button>
                      ) : (
                        <button
                          type="button"
                          data-testid={`onboarding-provider-auth-${provider.id}`}
                          disabled={authenticatingProviderId !== null}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[rgb(255_255_255_/_0.04)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:border-[rgb(255_255_255_/_0.2)] hover:bg-[rgb(255_255_255_/_0.08)] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                          onClick={() => onAuthenticateProvider(provider.id)}
                        >
                          {isAuthenticating && (
                            <Loader2 size={12} className="animate-spin" aria-hidden />
                          )}
                          {isAuthenticating ? 'Authenticating…' : 'Authenticate'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div
              data-testid="onboarding-empty"
              className="px-5 py-5 text-[12.5px] leading-[1.55] text-[var(--text-secondary)]"
            >
              <p className="m-0">
                Install a supported provider CLI such as Claude Code, Codex, or Antigravity, then
                re-check — or configure providers anytime in Settings → Providers.
              </p>
              <button
                type="button"
                data-testid="onboarding-open-settings"
                className="mt-3 inline-flex cursor-pointer items-center border-0 bg-transparent p-0 text-[12px] font-medium text-[var(--accent)] hover:underline focus-visible:outline-none"
                onClick={onOpenProviderSettings}
              >
                Open Provider Settings
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[rgb(255_255_255_/_0.015)] px-5 py-3">
          <button
            type="button"
            data-testid="onboarding-continue"
            className="inline-flex cursor-pointer items-center justify-center rounded-[7px] border-0 bg-[var(--text-primary)] px-4 py-1.5 text-[12.5px] font-semibold text-[var(--bg-base)] transition-[opacity,transform] duration-150 hover:opacity-90 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-offset-1 focus-visible:ring-offset-transparent"
            onClick={onContinue}
          >
            Continue
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(content, document.body);
  }
  return content;
};
