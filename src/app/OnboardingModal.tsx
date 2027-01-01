import React, { useEffect, useId, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Check, Loader2, RefreshCw, Sparkles } from 'lucide-react';
import { agentProviders, type AgentModel } from '../agentCatalog';
import type { DetectedProviderItem, ProviderUpdateItem, ProviderUpdateProgress } from './appTypes';
import { DurangoCreditsOnRampCard } from './DurangoCreditsBanner';
import {
  durangoCreditsUrl,
  shouldShowDurangoCreditsOnRamp,
} from './durangoCreditsOnRamp';
import { getDetectedProviders } from './onboarding';

const orionIconUrl = './icon.png';
const rowButtonClass =
  'inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[rgb(255_255_255_/_0.04)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:border-[rgb(255_255_255_/_0.2)] hover:bg-[rgb(255_255_255_/_0.08)] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]';

export type OnboardingModalProps = {
  providers: DetectedProviderItem[] | null;
  checking: boolean;
  authenticatingProviderId: string | null;
  verifyingProviderId?: string | null;
  /** Installed and latest versions, once checked. */
  providerVersions?: readonly ProviderUpdateItem[] | null;
  updatingProviderId?: string | null;
  updatesRunning?: boolean;
  updateProgress?: Pick<ProviderUpdateProgress, 'status' | 'phase' | 'percent'> | null;
  onCancelUpdate?: () => void;
  onUpdateProvider?: (providerId: string) => void;
  onAuthenticateProvider: (providerId: string) => void;
  onRecheck: () => void;
  onOpenProviderSettings: () => void;
  onContinue: () => void;
  onDismiss: () => void;
  accountAuthenticated?: boolean;
  accountBusy?: boolean;
  fxInstalled?: boolean;
  installError?: string | null;
  durangoCreditsDismissed?: boolean;
  recommendedValueModels?: readonly AgentModel[];
  webOrigin?: string | null;
  onSignInToDurango?: () => void;
  onOpenDurangoCredits?: () => void;
  onSelectStarterModel?: (model: AgentModel) => void;
  onDismissDurangoCredits?: () => void;
};

const updateLabel = (progress: OnboardingModalProps['updateProgress']) => {
  if (progress?.status === 'cancelling') return 'Stopping…';
  switch (progress?.phase) {
    case 'checking': return 'Checking for updates…';
    case 'installing': return 'Installing…';
    case 'downloading': return progress.percent == null ? 'Downloading…' : `Downloading ${progress.percent}%`;
    case 'verifying':
    case 'complete': return 'Verifying…';
    default: return 'Updating…';
  }
};

// First-download onboarding modal: scans for supported provider CLIs on the
// user's machine, shows which ones were detected and their auth status
// (Authenticated vs Authenticate button), and lets the user confirm via the
// header checkmark or click off to close into the bottom-left settings hint.
export const OnboardingModal: React.FC<OnboardingModalProps> = ({
  providers,
  checking,
  authenticatingProviderId,
  verifyingProviderId,
  providerVersions = null,
  updatingProviderId = null,
  updatesRunning = false,
  updateProgress,
  onCancelUpdate,
  onUpdateProvider,
  onAuthenticateProvider,
  onRecheck,
  onOpenProviderSettings,
  onContinue,
  onDismiss,
  accountAuthenticated = false,
  accountBusy = false,
  fxInstalled = false,
  installError,
  durangoCreditsDismissed = false,
  recommendedValueModels = [],
  webOrigin,
  onSignInToDurango,
  onOpenDurangoCredits,
  onSelectStarterModel,
  onDismissDurangoCredits,
}) => {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const detectedProviders = useMemo(() => getDetectedProviders(providers), [providers]);
  const initialScan = providers === null;
  const showCreditsOnRamp = useMemo(
    () => shouldShowDurangoCreditsOnRamp({ providers, dismissed: durangoCreditsDismissed }),
    [durangoCreditsDismissed, providers]
  );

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
        onDismissRef.current();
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
      data-testid="onboarding-backdrop"
      className="fixed inset-0 z-[1080] flex items-center justify-center bg-[rgb(6_6_8_/_0.68)] p-6 backdrop-blur-[6px] [-webkit-app-region:no-drag] animate-[modal-backdrop-in_160ms_var(--ease-out)_both]"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onDismiss();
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
        className="flex max-h-[calc(100vh-48px)] w-full max-w-[430px] flex-col overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-raised)] text-[var(--text-primary)] outline-none [box-shadow:0_24px_64px_rgb(0_0_0_/_0.65),inset_0_1px_0_rgb(255_255_255_/_0.05)] animate-[modal-in_200ms_var(--ease-out)_both]"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 pb-3.5 pt-4">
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

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="onboarding-recheck"
              disabled={checking}
              title="Re-check providers"
              aria-label="Re-check providers"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] border-0 bg-transparent text-[var(--text-muted)] transition-colors hover:bg-[rgb(255_255_255_/_0.06)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
              onClick={onRecheck}
            >
              <RefreshCw size={13} className={checking ? 'animate-spin' : ''} aria-hidden />
            </button>
            <button
              type="button"
              data-testid="onboarding-done"
              title="Done"
              aria-label="Done"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] border-0 bg-transparent text-[var(--success)] transition-colors hover:bg-[rgb(52_211_153_/_0.14)] active:scale-[0.95] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
              onClick={onContinue}
            >
              <Check size={15} strokeWidth={2.5} aria-hidden />
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {initialScan ? (
            <div
              data-testid="onboarding-loading"
              className="flex items-center gap-2.5 px-5 py-6 text-[12.5px] text-[var(--text-secondary)]"
            >
              <Loader2 size={14} className="shrink-0 animate-spin text-[var(--text-muted)]" aria-hidden />
              <span>Checking installed providers and authentication status…</span>
            </div>
          ) : detectedProviders.length > 0 ? (
            <div data-testid="onboarding-provider-list" className="py-2">
              {detectedProviders.map((provider) => {
                const Icon = providerIconById.get(provider.id as (typeof agentProviders)[number]['id']);
                const authenticated = provider.auth?.authenticated === true;
                const isVerifying = verifyingProviderId === provider.id;
                const isAuthenticating = authenticatingProviderId === provider.id || isVerifying;
                const versions = providerVersions?.find((item) => item.id === provider.id);
                const version = versions?.currentVersion ?? provider.currentVersion ?? provider.packageVersion;
                const updateRequired = versions?.updateRequired ?? provider.updateRequired ?? false;
                const unreadable = provider.id === 'codex' && !versions?.currentVersion && provider.currentVersion === null;
                const canUpdate = Boolean(onUpdateProvider) && (updateRequired || versions?.updateAvailable || unreadable);
                const versionLabel = [
                  version,
                  updateRequired ? (unreadable || !version ? 'Needs an update' : 'Outdated') :
                    unreadable ? (version ? 'Version check failed' : 'Version unavailable') :
                    versions?.updateAvailable ? 'Update available' : null,
                ].filter(Boolean).join(' · ');
                const isUpdating = updatingProviderId === provider.id;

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
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                          {provider.label}
                        </span>
                        {isUpdating ? (
                          <span role="status" className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                            <Loader2 size={12} className="animate-spin" aria-hidden />
                            {updateLabel(updateProgress)}
                          </span>
                        ) : versionLabel && (
                          <span
                            data-testid={`onboarding-provider-version-${provider.id}`}
                            className={`truncate text-[11px] ${updateRequired ? 'text-[var(--warning)]' : 'text-[var(--text-muted)]'}`}
                          >
                            {versionLabel}
                          </span>
                        )}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {isUpdating ? (
                        <button
                          type="button"
                          data-testid={`onboarding-provider-stop-${provider.id}`}
                          disabled={!onCancelUpdate || updateProgress?.status !== 'running' || updateProgress.phase === 'complete'}
                          className={rowButtonClass}
                          onClick={onCancelUpdate}
                        >
                          Stop
                        </button>
                      ) : canUpdate && (
                        <button
                          type="button"
                          data-testid={`onboarding-provider-update-${provider.id}`}
                          disabled={updatesRunning || authenticatingProviderId !== null || isVerifying}
                          title={versions?.latestVersion ? `Update to ${versions.latestVersion}` : undefined}
                          className={rowButtonClass}
                          onClick={() => onUpdateProvider?.(provider.id)}
                        >
                          Update
                        </button>
                      )}
                      {/* An outdated CLI can't sign in, so Update stands in for it. */}
                      {canUpdate && updateRequired && !authenticated ? null : authenticated ? (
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
                          disabled={authenticatingProviderId !== null || isUpdating || isVerifying}
                          className={rowButtonClass}
                          onClick={() => onAuthenticateProvider(provider.id)}
                        >
                          {isAuthenticating && (
                            <Loader2 size={12} className="animate-spin" aria-hidden />
                          )}
                          {isVerifying ? 'Checking sign-in…' : isAuthenticating ? 'Authenticating…' : 'Authenticate'}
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
          {showCreditsOnRamp && (
            <DurangoCreditsOnRampCard
              variant="onboarding"
              accountAuthenticated={accountAuthenticated}
              accountBusy={accountBusy}
              fxInstalled={fxInstalled}
              installError={installError}
              recommendedModels={recommendedValueModels}
              onSignInToDurango={onSignInToDurango ?? onOpenProviderSettings}
              onOpenCreditsBilling={
                onOpenDurangoCredits ??
                (() => {
                  void window.orion?.openExternalUrl?.(durangoCreditsUrl(webOrigin));
                })
              }
              onSelectStarterModel={onSelectStarterModel}
              onDismiss={onDismissDurangoCredits}
            />
          )}
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(content, document.body);
  }
  return content;
};

// Bottom-left pop-up shown right above the Settings gear when the user clicks
// off the onboarding modal, letting them know providers live in Settings → Providers.
export const OnboardingSettingsHint: React.FC<{
  onOpenProviderSettings: () => void;
  onDismiss: () => void;
}> = ({ onOpenProviderSettings, onDismiss }) => (
  <div
    role="status"
    data-testid="onboarding-settings-hint"
    className="fixed bottom-14 left-3 z-[80] w-[284px] max-w-[calc(100vw-24px)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-raised)] px-3.5 py-3 text-[var(--text-primary)] [box-shadow:0_16px_40px_rgb(0_0_0_/_0.55),inset_0_1px_0_rgb(255_255_255_/_0.05)] animate-[modal-in_180ms_var(--ease-out)_both]"
  >
    <p className="m-0 text-[12.5px] leading-[1.45] text-[var(--text-secondary)]">
      You can find and manage your providers anytime in{' '}
      <button
        type="button"
        data-testid="onboarding-settings-hint-link"
        className="inline cursor-pointer border-0 bg-transparent p-0 font-medium text-[var(--text-primary)] underline decoration-[var(--border-strong)] underline-offset-2 transition-colors hover:decoration-[var(--text-primary)]"
        onClick={onOpenProviderSettings}
      >
        Settings → Providers
      </button>
      .
    </p>
    <div className="mt-2.5 flex justify-end">
      <button
        type="button"
        data-testid="onboarding-settings-hint-dismiss"
        className="inline-flex cursor-pointer items-center justify-center rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[rgb(255_255_255_/_0.05)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[rgb(255_255_255_/_0.1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
        onClick={onDismiss}
      >
        Got it
      </button>
    </div>
  </div>
);
