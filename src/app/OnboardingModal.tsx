import React, { useEffect, useId, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Check, Loader2, RefreshCw, Sparkles } from 'lucide-react';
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
  const continueRef = useRef<HTMLButtonElement>(null);
  const onContinueRef = useRef(onContinue);
  onContinueRef.current = onContinue;

  const detectedProviders = useMemo(() => getDetectedProviders(providers), [providers]);
  const initialScan = providers === null;

  const providerIconById = useMemo(
    () => new Map(agentProviders.map((provider) => [provider.id, provider.icon])),
    []
  );

  useEffect(() => {
    continueRef.current?.focus();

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
      ? `Detected ${detectedProviders.length} supported ${detectedProviders.length === 1 ? 'provider' : 'providers'} on your machine.`
      : 'No supported provider CLIs were detected on your machine yet.';

  const content = (
    <div
      className="fixed inset-0 z-[1080] flex items-center justify-center bg-[rgb(8_8_10_/_0.62)] p-6 backdrop-blur-[4px] [-webkit-app-region:no-drag] animate-[modal-backdrop-in_160ms_var(--ease-out)_both]"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onContinue();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        data-testid="onboarding-modal"
        className="w-full max-w-[460px] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[color-mix(in_srgb,var(--bg-elevated)_94%,var(--bg-base))] px-6 pb-5 pt-6 text-[var(--text-primary)] [box-shadow:var(--shadow-lg),0_0_0_1px_rgb(255_255_255_/_0.04)] backdrop-blur-xl animate-[modal-in_200ms_var(--ease-out)_both]"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <img
              src={orionIconUrl}
              alt=""
              width={26}
              height={26}
              draggable={false}
              className="h-[26px] w-[26px] object-contain"
            />
          </div>
          <div className="min-w-0">
            <h2
              id={titleId}
              className="m-0 text-[16px] font-bold leading-snug tracking-[-0.01em] text-[var(--text-primary)]"
            >
              Welcome to Durango Code
            </h2>
            <p
              id={descriptionId}
              className="m-0 mt-1 text-[12.5px] leading-[1.45] text-[var(--text-muted)]"
            >
              {subtitle}
            </p>
          </div>
        </div>

        <div className="mt-4">
          {initialScan ? (
            <div
              data-testid="onboarding-loading"
              className="flex items-center gap-2.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-base)_72%,transparent)] px-3.5 py-4 text-[12.5px] text-[var(--text-secondary)]"
            >
              <Loader2 size={15} className="shrink-0 animate-spin text-[var(--accent)]" aria-hidden />
              <span>Checking installed providers and authentication status…</span>
            </div>
          ) : detectedProviders.length > 0 ? (
            <div
              data-testid="onboarding-provider-list"
              className="max-h-[min(360px,calc(100vh-220px))] divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-base)_72%,transparent)]"
            >
              {detectedProviders.map((provider) => {
                const Icon = providerIconById.get(provider.id as (typeof agentProviders)[number]['id']);
                const authenticated = provider.auth?.authenticated === true;
                const isAuthenticating = authenticatingProviderId === provider.id;

                return (
                  <div
                    key={provider.id}
                    data-testid={`onboarding-provider-${provider.id}`}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)]">
                        {Icon ? <Icon size={16} /> : <Sparkles size={14} />}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-[13px] font-semibold leading-tight text-[var(--text-primary)]">
                          {provider.label}
                        </div>
                        <div className="mt-0.5 text-[11.5px] leading-tight text-[var(--text-muted)]">
                          Detected
                        </div>
                      </div>
                    </div>

                    <div className="shrink-0">
                      {authenticated ? (
                        <span
                          data-testid={`onboarding-provider-status-${provider.id}`}
                          className="inline-flex items-center gap-1.5 rounded-full border border-[rgb(52_211_153_/_0.28)] bg-[rgb(52_211_153_/_0.12)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--success)]"
                        >
                          <Check size={12} strokeWidth={2.5} aria-hidden />
                          Authenticated
                        </span>
                      ) : provider.id === 'fx' ? (
                        <button
                          type="button"
                          data-testid={`onboarding-provider-auth-${provider.id}`}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-hover)] px-3 py-1 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[color-mix(in_srgb,var(--bg-hover)_82%,var(--text-primary)_18%)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                          onClick={onOpenProviderSettings}
                        >
                          Set up
                        </button>
                      ) : (
                        <button
                          type="button"
                          data-testid={`onboarding-provider-auth-${provider.id}`}
                          disabled={authenticatingProviderId !== null}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-hover)] px-3 py-1 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[color-mix(in_srgb,var(--bg-hover)_82%,var(--text-primary)_18%)] disabled:cursor-not-allowed disabled:opacity-55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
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
              className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-base)_72%,transparent)] px-3.5 py-3.5 text-[12.5px] leading-[1.5] text-[var(--text-secondary)]"
            >
              <p className="m-0">
                Install a supported provider CLI such as Claude Code, Codex, or Antigravity, then click
                Re-check — or configure providers anytime in Settings → Providers.
              </p>
              <button
                type="button"
                data-testid="onboarding-open-settings"
                className="mt-2.5 inline-flex cursor-pointer items-center text-[12px] font-medium text-[var(--accent)] hover:underline focus-visible:outline-none"
                onClick={onOpenProviderSettings}
              >
                Open Provider Settings
              </button>
            </div>
          )}
        </div>

        <div className="mt-5 flex items-center justify-between gap-2.5">
          <button
            type="button"
            data-testid="onboarding-recheck"
            disabled={checking}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-hover)] px-3 py-2 text-[12.5px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            onClick={onRecheck}
          >
            <RefreshCw size={13} className={checking ? 'animate-spin' : ''} aria-hidden />
            Re-check
          </button>

          <button
            ref={continueRef}
            type="button"
            data-testid="onboarding-continue"
            className="inline-flex cursor-pointer items-center justify-center rounded-[var(--radius-sm)] border border-transparent bg-[linear-gradient(135deg,var(--accent-strong),var(--accent-deep))] px-5 py-2 text-[12.5px] font-semibold text-[var(--on-accent)] transition-[transform,box-shadow,opacity] duration-150 hover:-translate-y-px hover:shadow-[0_4px_14px_color-mix(in_srgb,var(--accent-deep)_30%,transparent)] active:translate-y-0 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-offset-1 focus-visible:ring-offset-transparent"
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
