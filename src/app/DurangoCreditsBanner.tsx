import React from 'react';
import {
  Check,
  Coins,
  ExternalLink,
  Loader2,
  LogIn,
  Sparkles,
  X,
} from 'lucide-react';
import type { AgentModel } from '../agentCatalog';
import { useFxInstall } from './fxInstall';

export type DurangoCreditsOnRampCardProps = {
  /** 'welcome' renders as a standalone card on empty threads; 'onboarding' fits cleanly inside OnboardingModal. */
  variant?: 'welcome' | 'onboarding';
  accountAuthenticated: boolean;
  accountBusy?: boolean;
  fxInstalled: boolean;
  installError?: string | null;
  recommendedModels: readonly AgentModel[];
  selectedModelId?: string | null;
  onSignInToDurango: () => void;
  onOpenCreditsBilling: () => void;
  onSelectStarterModel?: (model: AgentModel) => void;
  onDismiss?: () => void;
};

const FALLBACK_VALUE_MODEL_COPY = 'Claude Haiku, GPT-6 Luna, DeepSeek, or GLM';

const formatValueModelList = (
  models: readonly AgentModel[] | undefined,
  fallback = FALLBACK_VALUE_MODEL_COPY
): string => {
  if (!models || models.length === 0) return fallback;
  const labels = models
    .slice(0, 4)
    .map((model) => model.label.trim())
    .filter(Boolean);
  if (labels.length === 0) return fallback;
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} or ${labels[1]}`;
  return `${labels.slice(0, -1).join(', ')}, or ${labels[labels.length - 1]}`;
};

/**
 * Non-intrusive, dismissible Durango Credits on-ramp shown ONLY when the user
 * does not have a local coding agent subscription/CLI authenticated. Guides
 * new users to $5+ pay-as-you-go Durango Credits and recommends value models
 * (Haiku, Luna, DeepSeek, GLM) so $5 stretches across many coding tasks while
 * keeping every model freely selectable.
 */
export const DurangoCreditsOnRampCard: React.FC<DurangoCreditsOnRampCardProps> = ({
  variant = 'welcome',
  accountAuthenticated,
  accountBusy = false,
  fxInstalled,
  installError,
  recommendedModels,
  selectedModelId,
  onSignInToDurango,
  onOpenCreditsBilling,
  onSelectStarterModel,
  onDismiss,
}) => {
  const fxInstall = useFxInstall();
  const effectiveInstallError = installError !== undefined ? installError : fxInstall.error;
  const topStarter = recommendedModels[0] ?? null;
  const recommendedCopy = formatValueModelList(recommendedModels);
  const isOnboarding = variant === 'onboarding';

  return (
    <section
      data-testid={
        isOnboarding ? 'onboarding-durango-credits-onramp' : 'durango-credits-onramp-card'
      }
      aria-label="Durango Credits"
      className={
        isOnboarding
          ? 'border-t border-[var(--border-subtle)] bg-[rgb(255_255_255_/_0.02)] px-5 py-4 text-left'
          : 'mt-6 w-full max-w-[520px] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-raised)] px-4 py-3.5 text-left text-[var(--text-primary)] [box-shadow:0_14px_36px_rgb(0_0_0_/_0.4),inset_0_1px_0_rgb(255_255_255_/_0.04)]'
      }
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-sm)] bg-[var(--accent-soft)] text-[var(--accent)]"
            aria-hidden
          >
            <Coins size={13} />
          </span>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <h3 className="m-0 text-[13px] font-semibold leading-snug text-[var(--text-primary)]">
              No coding subscription? Use Durango Credits
            </h3>
            <span className="inline-flex items-center rounded-full border border-[var(--border-default)] bg-[rgb(255_255_255_/_0.04)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
              From $5
            </span>
          </div>
        </div>
        {onDismiss && (
          <button
            type="button"
            data-testid="durango-credits-onramp-dismiss"
            aria-label="Dismiss Durango Credits suggestion"
            title="Dismiss"
            onClick={onDismiss}
            className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] border-0 bg-transparent text-[var(--text-muted)] transition-colors hover:bg-[rgb(255_255_255_/_0.06)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
          >
            <X size={13} aria-hidden />
          </button>
        )}
      </div>

      <p className="m-0 mt-1.5 text-[12px] leading-[1.5] text-[var(--text-secondary)]">
        {accountAuthenticated
          ? 'Pay as you go with no separate monthly coding plan. Add Durango Credits to run coding agents directly in Durango Code.'
          : 'Pay as you go from $5 — no separate coding subscription needed. Sign in to Durango and add credits to start coding right away.'}
      </p>

      <div
        data-testid="durango-credits-value-tip"
        className="mt-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[rgb(255_255_255_/_0.025)] px-3 py-2 text-[11.5px] leading-[1.45] text-[var(--text-secondary)]"
      >
        <div className="flex items-start gap-1.5">
          <Sparkles size={12} className="mt-0.5 shrink-0 text-[var(--accent)]" aria-hidden />
          <span>
            <strong className="font-medium text-[var(--text-primary)]">Make $5 go further:</strong>{' '}
            Start with a value model like{' '}
            <span className="text-[var(--text-primary)]">{recommendedCopy}</span> instead of heavy
            frontier models. Every model stays unlocked — switch anytime.
          </span>
        </div>

        {recommendedModels.length > 0 && onSelectStarterModel && (
          <div
            data-testid="durango-credits-value-models"
            className="mt-2 flex flex-wrap items-center gap-1.5"
          >
            {recommendedModels.map((model) => {
              const isSelected = selectedModelId === model.id;
              return (
                <button
                  key={model.id}
                  type="button"
                  data-testid={`durango-credits-model-${model.slug}`}
                  disabled={accountAuthenticated ? fxInstall.installing : accountBusy}
                  onClick={() => onSelectStarterModel(model)}
                  title={
                    !accountAuthenticated
                      ? `Sign in to Durango to start using ${model.label}`
                      : fxInstalled
                        ? `Switch to ${model.label} (recommended value model)`
                        : `Install fx and switch to ${model.label}`
                  }
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                    isSelected
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                      : 'border-[var(--border-default)] bg-[rgb(255_255_255_/_0.03)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:bg-[rgb(255_255_255_/_0.07)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {isSelected && <Check size={10} className="text-[var(--accent)]" aria-hidden />}
                  <span>{model.label}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {!accountAuthenticated ? (
          <>
            <button
              type="button"
              data-testid="durango-credits-signin"
              disabled={accountBusy}
              onClick={onSignInToDurango}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border-0 bg-[var(--accent)] px-3 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            >
              {accountBusy ? (
                <Loader2 size={12} className="animate-spin" aria-hidden />
              ) : (
                <LogIn size={12} aria-hidden />
              )}
              <span>{accountBusy ? 'Opening sign-in…' : 'Sign in to Durango'}</span>
            </button>
            <button
              type="button"
              data-testid="durango-credits-buy"
              onClick={onOpenCreditsBilling}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[rgb(255_255_255_/_0.04)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[rgb(255_255_255_/_0.08)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            >
              <span>Add credits ($5+)</span>
              <ExternalLink size={11} aria-hidden />
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              data-testid="durango-credits-buy"
              onClick={onOpenCreditsBilling}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border-0 bg-[var(--accent)] px-3 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            >
              <span>Add Durango Credits ($5+)</span>
              <ExternalLink size={11} aria-hidden />
            </button>
            {!fxInstalled && topStarter && onSelectStarterModel && (
              <button
                type="button"
                data-testid="durango-credits-starter"
                disabled={fxInstall.installing}
                onClick={() => onSelectStarterModel(topStarter)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[rgb(255_255_255_/_0.04)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[rgb(255_255_255_/_0.08)] disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
              >
                {fxInstall.installing && (
                  <Loader2 size={12} className="animate-spin" aria-hidden />
                )}
                <span>
                  {fxInstall.installing ? 'Installing fx…' : `Start with ${topStarter.label}`}
                </span>
              </button>
            )}
          </>
        )}
      </div>
      {effectiveInstallError && (
        <p
          role="alert"
          data-testid="durango-credits-install-error"
          className="m-0 mt-2 text-[11.5px] leading-snug text-[var(--danger,#f87171)]"
        >
          Install failed: {effectiveInstallError}
        </p>
      )}
    </section>
  );
};

export type DurangoCreditsModelPickerHintProps = {
  accountAuthenticated: boolean;
  recommendedModels?: readonly AgentModel[];
  onSignInToDurango?: () => void;
  onOpenCredits: () => void;
  onDismiss: () => void;
};

/**
 * Compact value-model tip rendered inside the Model Picker's `fx` tab ONLY when
 * the user has no authenticated local coding agent subscription and hasn't
 * dismissed the on-ramp. All models remain freely selectable.
 */
export const DurangoCreditsModelPickerHint: React.FC<DurangoCreditsModelPickerHintProps> = ({
  accountAuthenticated,
  recommendedModels,
  onSignInToDurango,
  onOpenCredits,
  onDismiss,
}) => (
  <div
    data-testid="model-picker-durango-credits-hint"
    className="mx-1 mb-1.5 mt-1 rounded-lg border border-white/10 bg-white/[0.035] px-3 py-2 text-left"
  >
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0 text-[11.5px] leading-snug text-[var(--text-secondary,#a3a3a3)]">
        <span className="font-medium text-[var(--text-primary,#e5e5e5)]">
          Stretching $5 Durango Credits?
        </span>{' '}
        Value models like{' '}
        <span className="text-[var(--text-primary,#e5e5e5)]">
          {formatValueModelList(recommendedModels, 'Haiku, Luna, DeepSeek, or GLM')}
        </span>{' '}
        go much further than heavy frontier models.
      </div>
      <button
        type="button"
        data-testid="model-picker-durango-credits-dismiss"
        aria-label="Dismiss Durango Credits tip"
        onClick={onDismiss}
        className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded border-0 bg-transparent text-[var(--text-muted,#737373)] transition-colors hover:bg-white/10 hover:text-[var(--text-primary,#e5e5e5)]"
      >
        <X size={11} aria-hidden />
      </button>
    </div>
    <div className="mt-1.5 flex flex-wrap items-center gap-2">
      {!accountAuthenticated && onSignInToDurango && (
        <button
          type="button"
          data-testid="model-picker-durango-signin"
          onClick={onSignInToDurango}
          className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent p-0 text-[11.5px] font-medium text-[var(--accent)] hover:underline"
        >
          Sign in to Durango
        </button>
      )}
      <button
        type="button"
        data-testid="model-picker-durango-buy"
        onClick={onOpenCredits}
        className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent p-0 text-[11.5px] font-medium text-[var(--accent)] hover:underline"
      >
        <span>Add credits ($5+)</span>
        <ExternalLink size={10} aria-hidden />
      </button>
    </div>
  </div>
);
