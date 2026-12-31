// Durango Credits on-ramp: conditional detection gating (hidden whenever any
// local coding agent subscription/CLI is authenticated), value-model
// recommendations (Haiku, Luna, DeepSeek, GLM), store dismissal persistence,
// and UI markup across OnboardingModal, welcome card, and ModelPickerPopover.
//
//   bun scripts/test-durango-credits-onramp.tsx
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  agentProviders,
  fallbackAgentModels,
  type AgentModel,
} from '../src/agentCatalog';
import type {
  DetectedProviderItem,
  ProviderDetectionState,
  ProviderUpdateState,
} from '../src/app/appTypes';
import {
  DURANGO_CREDITS_URL,
  durangoCreditsUrl,
  getRecommendedDurangoValueModels,
  hasAuthenticatedLocalCodingAgent,
  hasIndeterminateProviderAuth,
  isDurangoValueModel,
  isFxInstalledInModels,
  isFxOnlyDurangoCredits,
  pickRecommendedDurangoValueModel,
  resolveLatestDetectedProviders,
  shouldShowDurangoCreditsOnRamp,
} from '../src/app/durangoCreditsOnRamp';
import { DurangoCreditsOnRampCard } from '../src/app/DurangoCreditsBanner';
import { ModelPickerPopover } from '../src/app/ModelPickerPopover';
import { OnboardingModal } from '../src/app/OnboardingModal';
import { pickDefaultModelForProviders } from '../src/app/onboarding';
import { useOrionStore, type OrionState } from '../src/store';
import { mergePersistedState } from '../src/store/persistence';

const makeProvider = (
  id: string,
  label: string,
  {
    installed = true,
    enabled = true,
    authenticated = false,
    status,
    detail,
  }: {
    installed?: boolean;
    enabled?: boolean;
    authenticated?: boolean | null;
    status?: DetectedProviderItem['auth']['status'];
    detail?: string;
  } = {}
): DetectedProviderItem => ({
  id,
  label,
  command: id === 'antigravity' ? 'agy' : id === 'cursor' ? 'cursor-agent' : id,
  enabled,
  installed,
  path: installed ? `/usr/local/bin/${id}` : null,
  auth: {
    authenticated: installed ? authenticated : false,
    status:
      status ??
      (!installed
        ? 'missing'
        : authenticated === true
          ? 'authenticated'
          : authenticated === false
            ? 'unauthenticated'
            : 'unknown'),
    label: !installed
      ? 'Not installed'
      : authenticated === true
        ? 'Authenticated'
        : 'Not authenticated',
    ...(detail ? { detail } : {}),
  },
});

// 1. Detection gating: never shown before detection completes.
assert.equal(hasAuthenticatedLocalCodingAgent(null), false);
assert.equal(hasAuthenticatedLocalCodingAgent(undefined), false);
assert.equal(hasAuthenticatedLocalCodingAgent([]), false);
assert.equal(shouldShowDurangoCreditsOnRamp({ providers: null }), false);
assert.equal(shouldShowDurangoCreditsOnRamp({ providers: undefined }), false);
assert.equal(shouldShowDurangoCreditsOnRamp({ providers: [] }), false);

// 2. Detection gating: MUST stay hidden if ANY local coding CLI is authenticated.
const localCliProviders = [
  ['claude', 'Claude Code'],
  ['codex', 'Codex'],
  ['cursor', 'Cursor Agent'],
  ['antigravity', 'Antigravity'],
  ['grok', 'Grok'],
  ['kimi', 'Kimi Code'],
  ['muse', 'Muse Code'],
  ['opencode', 'OpenCode'],
] as const;

for (const [id, label] of localCliProviders) {
  const providers = [
    makeProvider(id, label, { installed: true, authenticated: true }),
    makeProvider('fx', 'fx', { installed: false }),
  ];
  assert.equal(
    hasAuthenticatedLocalCodingAgent(providers),
    true,
    `authenticated ${id} must count as an authenticated local coding agent`
  );
  assert.equal(
    shouldShowDurangoCreditsOnRamp({ providers }),
    false,
    `Durango Credits on-ramp must stay hidden when ${id} is authenticated`
  );
}

// 3. Detection gating: fx backed by external subscription/gateway hides the on-ramp,
// while fx backed ONLY by Durango credits still counts as no external subscription.
for (const detail of [
  'Ready — ChatGPT',
  'Ready — Grok',
  'Ready — Vercel AI Gateway',
  'Ready — Durango credits · ChatGPT',
  'Ready — Durango credits · Vercel AI Gateway',
]) {
  const fxExternal = makeProvider('fx', 'fx', {
    installed: true,
    authenticated: true,
    detail,
  });
  assert.equal(isFxOnlyDurangoCredits(fxExternal), false, `${detail} is not Durango-only`);
  assert.equal(
    hasAuthenticatedLocalCodingAgent([fxExternal]),
    true,
    `${detail} counts as external subscription/gateway`
  );
  assert.equal(shouldShowDurangoCreditsOnRamp({ providers: [fxExternal] }), false);
}

const fxDurangoOnly = makeProvider('fx', 'fx', {
  installed: true,
  authenticated: true,
  detail: 'Ready — Durango credits',
});
assert.equal(isFxOnlyDurangoCredits(fxDurangoOnly), true);
assert.equal(hasAuthenticatedLocalCodingAgent([fxDurangoOnly]), false);
assert.equal(shouldShowDurangoCreditsOnRamp({ providers: [fxDurangoOnly] }), true);

// 4. Detection gating: shown when nothing is installed or CLIs are unauthenticated/disabled.
const uninstalledOnly = [
  makeProvider('claude', 'Claude Code', { installed: false }),
  makeProvider('codex', 'Codex', { installed: false }),
];
assert.equal(shouldShowDurangoCreditsOnRamp({ providers: uninstalledOnly }), true);

const unauthenticatedOnly = [
  makeProvider('claude', 'Claude Code', { installed: true, authenticated: false }),
  makeProvider('codex', 'Codex', { installed: true, authenticated: false }),
];
assert.equal(shouldShowDurangoCreditsOnRamp({ providers: unauthenticatedOnly }), true);

const disabledOnly = [
  makeProvider('claude', 'Claude Code', { installed: true, enabled: false, authenticated: true }),
  makeProvider('codex', 'Codex', { installed: false }),
];
assert.equal(shouldShowDurangoCreditsOnRamp({ providers: disabledOnly }), true);

// Dismissed always stays hidden.
assert.equal(
  shouldShowDurangoCreditsOnRamp({ providers: uninstalledOnly, dismissed: true }),
  false
);

// 4b. Fail CLOSED on indeterminate / errored auth probes (timeouts, unknown status).
const timedOutClaude = [
  makeProvider('claude', 'Claude Code', { installed: true, authenticated: null, status: 'error' }),
  makeProvider('codex', 'Codex', { installed: false }),
];
assert.equal(hasIndeterminateProviderAuth(timedOutClaude), true);
assert.equal(
  shouldShowDurangoCreditsOnRamp({ providers: timedOutClaude }),
  false,
  'errored/timed-out local CLI auth probe must hide the Durango Credits on-ramp'
);

const unknownStatusCodex = [
  makeProvider('codex', 'Codex', { installed: true, authenticated: null, status: 'unknown' }),
];
assert.equal(hasIndeterminateProviderAuth(unknownStatusCodex), true);
assert.equal(
  shouldShowDurangoCreditsOnRamp({ providers: unknownStatusCodex }),
  false,
  'indeterminate local CLI auth probe (authenticated: null) must hide the on-ramp'
);

const unknownFalseStatus = [
  makeProvider('grok', 'Grok', { installed: true, authenticated: false, status: 'unknown' }),
];
assert.equal(hasIndeterminateProviderAuth(unknownFalseStatus), true);
assert.equal(
  shouldShowDurangoCreditsOnRamp({ providers: unknownFalseStatus }),
  false,
  'unknown status on an installed enabled provider must fail closed'
);

const indeterminateFx = [
  makeProvider('fx', 'fx', { installed: true, authenticated: null, status: 'unknown' }),
];
assert.equal(hasIndeterminateProviderAuth(indeterminateFx), true);
assert.equal(
  shouldShowDurangoCreditsOnRamp({ providers: indeterminateFx }),
  false,
  'indeterminate fx auth probe must fail closed'
);

const disabledIndeterminate = [
  makeProvider('claude', 'Claude Code', {
    installed: true,
    enabled: false,
    authenticated: null,
    status: 'error',
  }),
  makeProvider('codex', 'Codex', { installed: false }),
];
assert.equal(hasIndeterminateProviderAuth(disabledIndeterminate), false);
assert.equal(
  shouldShowDurangoCreditsOnRamp({ providers: disabledIndeterminate }),
  true,
  'disabled provider with indeterminate auth does not block the on-ramp'
);

// 5. resolveLatestDetectedProviders picks the fresher snapshot without extra shell checks.
const olderDetect: ProviderDetectionState = {
  checkedAt: '2026-12-08T10:00:00.000Z',
  providers: uninstalledOnly,
};
const newerUpdates: ProviderUpdateState = {
  checkedAt: '2026-12-08T10:05:00.000Z',
  updatesAvailable: 0,
  providers: [
    {
      ...makeProvider('claude', 'Claude Code', { installed: true, authenticated: true }),
      updateAvailable: false,
      status: 'current',
    },
  ],
};
assert.equal(resolveLatestDetectedProviders(null, null), null);
assert.equal(resolveLatestDetectedProviders(olderDetect, null), olderDetect.providers);
assert.equal(resolveLatestDetectedProviders(null, newerUpdates), newerUpdates.providers);
assert.equal(
  resolveLatestDetectedProviders(olderDetect, newerUpdates),
  newerUpdates.providers,
  'newer update snapshot supersedes older onboarding detection'
);
assert.equal(
  hasAuthenticatedLocalCodingAgent(resolveLatestDetectedProviders(olderDetect, newerUpdates)),
  true
);

// 6. Value-model recommendation logic.
const liveCatalogWithValueModels: AgentModel[] = [
  ...fallbackAgentModels.filter(model => model.id !== 'fx:deepseek/deepseek-v4.1-flash-1214'),
  {
    id: 'fx:deepseek/deepseek-chat',
    providerId: 'fx',
    providerLabel: 'fx',
    label: 'DeepSeek V3.2',
    slug: 'deepseek/deepseek-chat',
    available: true,
  },
  {
    id: 'fx:z-ai/glm-5',
    providerId: 'fx',
    providerLabel: 'fx',
    label: 'GLM-5',
    slug: 'z-ai/glm-5',
    available: true,
  },
  {
    id: 'fx:anthropic/claude-haiku-5.1',
    providerId: 'fx',
    providerLabel: 'fx',
    label: 'Claude Haiku 5.1',
    slug: 'anthropic/claude-haiku-5.1',
    available: true,
  },
  {
    id: 'fx:moonshotai/kimi-k3.1-pro-highspeed',
    providerId: 'fx',
    providerLabel: 'fx',
    label: 'Kimi K3.1 Pro',
    slug: 'moonshotai/kimi-k3.1-pro-highspeed',
    available: true,
  },
];

// Value models are identified accurately and frontier models are excluded.
assert.equal(
  isDurangoValueModel({ providerId: 'fx', slug: 'anthropic/claude-haiku-5.5', label: 'Claude Haiku 5.5' }),
  true
);
assert.equal(
  isDurangoValueModel({ providerId: 'fx', slug: 'openai/gpt-6-luna', label: 'GPT-6 Luna' }),
  true
);
assert.equal(
  isDurangoValueModel({ providerId: 'fx', slug: 'deepseek/deepseek-chat', label: 'DeepSeek V3.2' }),
  true
);
assert.equal(
  isDurangoValueModel({ providerId: 'fx', slug: 'z-ai/glm-5', label: 'GLM-5' }),
  true
);
assert.equal(
  isDurangoValueModel({ providerId: 'fx', slug: 'google/gemini-3.8-flash', label: 'Gemini 3.8 Flash' }),
  true
);
assert.equal(
  isDurangoValueModel({ providerId: 'fx', slug: 'moonshotai/kimi-k3', label: 'Kimi K3' }),
  true
);

// Heavy frontier models and premium speed/tier variants must NOT be recommended as starter value models.
for (const slug of [
  'anthropic/claude-opus-5.5',
  'anthropic/claude-sonnet-5.5',
  'openai/gpt-6-astra',
  'openai/gpt-6.1-sol',
  'x-ai/grok-4.7',
  'moonshotai/kimi-k3.1-pro',
  'openai/gpt-6-luna-fast',
  'deepseek/deepseek-v4.1-flash-1017-ultrafast',
  'z-ai/glm-5.3-prime',
  'moonshotai/kimi-k3-fast',
  'moonshotai/kimi-k2.7-code-highspeed',
]) {
  assert.equal(
    isDurangoValueModel({ providerId: 'fx', slug, label: slug }),
    false,
    `frontier or premium-speed model ${slug} must not be classified as a value starter model`
  );
}

// Adult-only variants must never displace regular models in the starter list.
for (const slug of ['venice/text/deepseek-v4-1-flash-1214-unrestricted', 'venice/text/obliteratus-kimi-k3-1-pro']) {
  assert.equal(isDurangoValueModel({ providerId: 'fx', slug, label: slug }), false);
}

// Non-fx models are not Durango Credits inference routes.
assert.equal(
  isDurangoValueModel({ providerId: 'claude', slug: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' }),
  false
);

// Live catalog returns Haiku, Luna, DeepSeek, GLM (deduped by family, ordered).
assert.deepEqual(
  getRecommendedDurangoValueModels(liveCatalogWithValueModels, 4).map((m) => m.id),
  [
    'fx:anthropic/claude-haiku-5.5',
    'fx:openai/gpt-6-luna',
    'fx:deepseek/deepseek-chat',
    'fx:z-ai/glm-5',
  ]
);
assert.equal(
  pickRecommendedDurangoValueModel(liveCatalogWithValueModels)?.id,
  'fx:anthropic/claude-haiku-5.5'
);

// Static fallback catalog still returns value models even when fx CLI isn't installed yet.
const fxUninstalledModels = fallbackAgentModels.map((model) =>
  model.providerId === 'fx' ? { ...model, available: false } : model
);
assert.equal(isFxInstalledInModels(fxUninstalledModels, uninstalledOnly), false);
assert.deepEqual(
  getRecommendedDurangoValueModels(fxUninstalledModels, 4).map((m) => m.id),
  [
    'fx:anthropic/claude-haiku-5.5',
    'fx:openai/gpt-6-luna',
    'fx:deepseek/deepseek-v4.1-flash-1214',
    'fx:google/gemini-3.8-flash',
  ]
);

// 7. pickDefaultModelForProviders picks a value starter model when fx is Durango-credits-only.
assert.equal(
  pickDefaultModelForProviders({
    providers: [fxDurangoOnly],
    models: fallbackAgentModels,
  }),
  'fx:anthropic/claude-haiku-5.5',
  'Durango-credits-only fx user defaults to a value model instead of burning $5 on a frontier model'
);
assert.equal(
  pickDefaultModelForProviders({
    providers: [
      makeProvider('fx', 'fx', {
        installed: true,
        authenticated: true,
        detail: 'Ready — ChatGPT',
      }),
    ],
    models: fallbackAgentModels,
  }),
  'fx:openai/gpt-6.3-astra',
  'fx user with an external subscription keeps standard favorite ordering'
);

// 8. Credits URL builder.
assert.equal(DURANGO_CREDITS_URL, 'https://durango.sh/?settings=usage&section=buy-credits');
assert.equal(durangoCreditsUrl(), DURANGO_CREDITS_URL);
assert.equal(
  durangoCreditsUrl('https://durango.sh'),
  'https://durango.sh/?settings=usage&section=buy-credits'
);
assert.equal(
  durangoCreditsUrl('http://127.0.0.1:3000'),
  'http://127.0.0.1:3000/?settings=usage&section=buy-credits'
);
assert.equal(durangoCreditsUrl('not a url'), DURANGO_CREDITS_URL);

// 9. Store persistence for durangoCreditsOnRampDismissed.
const baseState = useOrionStore.getState();
assert.equal(mergePersistedState(undefined, baseState).durangoCreditsOnRampDismissed, false);
assert.equal(
  mergePersistedState({ projects: [] } as Partial<OrionState>, baseState)
    .durangoCreditsOnRampDismissed,
  false
);
assert.equal(
  mergePersistedState(
    { durangoCreditsOnRampDismissed: true } as Partial<OrionState>,
    baseState
  ).durangoCreditsOnRampDismissed,
  true
);

// 10. UI markup verification.
const noop = () => {};
const sampleValueModels = getRecommendedDurangoValueModels(liveCatalogWithValueModels, 4);

// OnboardingModal: hidden when Claude is authenticated, shown when no local agent is authenticated.
const onboardingWithClaude = renderToStaticMarkup(
  <OnboardingModal
    providers={[makeProvider('claude', 'Claude Code', { installed: true, authenticated: true })]}
    checking={false}
    authenticatingProviderId={null}
    onAuthenticateProvider={noop}
    onRecheck={noop}
    onOpenProviderSettings={noop}
    onContinue={noop}
    onDismiss={noop}
    recommendedValueModels={sampleValueModels}
  />
);
assert.doesNotMatch(
  onboardingWithClaude,
  /data-testid="onboarding-durango-credits-onramp"/,
  'OnboardingModal must not render Durango Credits on-ramp when Claude is authenticated'
);

const onboardingUnauthenticated = renderToStaticMarkup(
  <OnboardingModal
    providers={unauthenticatedOnly}
    checking={false}
    authenticatingProviderId={null}
    onAuthenticateProvider={noop}
    onRecheck={noop}
    onOpenProviderSettings={noop}
    onContinue={noop}
    onDismiss={noop}
    accountAuthenticated={false}
    recommendedValueModels={sampleValueModels}
    onSelectStarterModel={noop}
    onDismissDurangoCredits={noop}
  />
);
assert.match(onboardingUnauthenticated, /data-testid="onboarding-durango-credits-onramp"/);
assert.match(onboardingUnauthenticated, /max-h-\[calc\(100vh-48px\)\]/);
assert.match(onboardingUnauthenticated, /min-h-0 flex-1 overflow-y-auto/);
assert.match(onboardingUnauthenticated, /data-testid="durango-credits-onramp-dismiss"/);
assert.match(onboardingUnauthenticated, /From \$5/);
assert.match(
  onboardingUnauthenticated,
  /Claude Haiku 5\.5, GPT-6 Luna, DeepSeek V3\.2, or GLM-5/
);
assert.match(onboardingUnauthenticated, /Sign in to Durango to start using Claude Haiku 5\.5/);
assert.match(onboardingUnauthenticated, /Sign in to Durango/);
assert.match(onboardingUnauthenticated, /Add credits \(\$5\+\)/);

// OnboardingModal respects durangoCreditsDismissed.
const onboardingDismissedCredits = renderToStaticMarkup(
  <OnboardingModal
    providers={unauthenticatedOnly}
    checking={false}
    authenticatingProviderId={null}
    onAuthenticateProvider={noop}
    onRecheck={noop}
    onOpenProviderSettings={noop}
    onContinue={noop}
    onDismiss={noop}
    durangoCreditsDismissed={true}
    recommendedValueModels={sampleValueModels}
  />
);
assert.doesNotMatch(onboardingDismissedCredits, /data-testid="onboarding-durango-credits-onramp"/);

// Welcome card: signed-out vs signed-in markup + fallback copy sync + install error surface.
const fallbackValueModels = getRecommendedDurangoValueModels(fxUninstalledModels, 4);
const welcomeSignedOutFallback = renderToStaticMarkup(
  <DurangoCreditsOnRampCard
    variant="welcome"
    accountAuthenticated={false}
    fxInstalled={false}
    recommendedModels={fallbackValueModels}
    onSignInToDurango={noop}
    onOpenCreditsBilling={noop}
    onSelectStarterModel={noop}
    onDismiss={noop}
  />
);
assert.match(
  welcomeSignedOutFallback,
  /Claude Haiku 5\.5, GPT-6 Luna, DeepSeek V4\.1 Flash 1214, or Gemini 3\.8 Flash/,
  'banner copy must stay in sync with the fallback pills rendered right below it'
);

const welcomeSignedOut = renderToStaticMarkup(
  <DurangoCreditsOnRampCard
    variant="welcome"
    accountAuthenticated={false}
    fxInstalled={false}
    recommendedModels={sampleValueModels}
    onSignInToDurango={noop}
    onOpenCreditsBilling={noop}
    onSelectStarterModel={noop}
    onDismiss={noop}
  />
);
assert.match(welcomeSignedOut, /data-testid="durango-credits-onramp-card"/);
assert.match(welcomeSignedOut, /data-testid="durango-credits-onramp-dismiss"/);
assert.match(welcomeSignedOut, /data-testid="durango-credits-signin"/);
assert.match(welcomeSignedOut, /data-testid="durango-credits-buy"/);
assert.match(welcomeSignedOut, /data-testid="durango-credits-model-anthropic\/claude-haiku-5\.5"/);
assert.match(welcomeSignedOut, /data-testid="durango-credits-model-deepseek\/deepseek-chat"/);
assert.match(welcomeSignedOut, /data-testid="durango-credits-model-z-ai\/glm-5"/);

const welcomeSignedIn = renderToStaticMarkup(
  <DurangoCreditsOnRampCard
    variant="welcome"
    accountAuthenticated={true}
    fxInstalled={false}
    installError="Network timeout downloading fx"
    recommendedModels={sampleValueModels}
    onSignInToDurango={noop}
    onOpenCreditsBilling={noop}
    onSelectStarterModel={noop}
    onDismiss={noop}
  />
);
assert.doesNotMatch(welcomeSignedIn, /data-testid="durango-credits-signin"/);
assert.match(welcomeSignedIn, /Add Durango Credits \(\$5\+\)/);
assert.match(welcomeSignedIn, /Start with Claude Haiku 5\.5/);
assert.match(welcomeSignedIn, /data-testid="durango-credits-install-error"/);
assert.match(welcomeSignedIn, /Install failed: Network timeout downloading fx/);

// ModelPickerPopover: shows value hint & Value badges when hint is active,
// keeps frontier models unlocked/enabled, and hides both when hint is absent.
const fxModels = liveCatalogWithValueModels.filter((m) => m.providerId === 'fx');
const pickerWithHint = renderToStaticMarkup(
  <ModelPickerPopover
    providers={agentProviders}
    models={fxModels}
    activeProviderId="fx"
    onActiveProviderChange={noop}
    search=""
    onSearchChange={noop}
    selectedModelId="fx:anthropic/claude-haiku-5.5"
    onSelect={noop}
    durangoCreditsHint={{
      accountAuthenticated: true,
      onOpenCredits: noop,
      onDismiss: noop,
    }}
  />
);
const tabs = Array.from(pickerWithHint.matchAll(/role="tab"[^>]*aria-label="([^"]+)"/g), match => match[1]);
assert.deepEqual(tabs.slice(0, 2), ['Durango (fx)', 'Grok']);
assert.equal(agentProviders[0].id, 'grok', 'the picker preserves the shared provider order');
assert.ok((pickerWithHint.match(/href="\.\/icon.png"/g) ?? []).length >= fxModels.length + 1);
assert.match(pickerWithHint, /Uncensored <span>2<\/span>/);
assert.match(pickerWithHint, /data-testid="model-picker-durango-credits-hint"/);
assert.match(pickerWithHint, /data-testid="model-value-badge-anthropic\/claude-haiku-5\.5"/);
assert.match(
  pickerWithHint,
  /<span class="min-w-0 truncate">Claude Haiku 5\.5<\/span><span data-testid="model-value-badge-anthropic\/claude-haiku-5\.5" class="inline-flex shrink-0/,
  'label text truncates cleanly without clipping the shrink-0 Value badge'
);
assert.match(pickerWithHint, /data-testid="model-value-badge-openai\/gpt-6-luna"/);
assert.match(pickerWithHint, /data-testid="model-value-badge-deepseek\/deepseek-chat"/);
assert.match(pickerWithHint, /data-testid="model-value-badge-z-ai\/glm-5"/);
assert.doesNotMatch(pickerWithHint, /data-testid="model-value-badge-anthropic\/claude-opus-5\.6"/);
assert.match(pickerWithHint, /Claude Opus 5\.6/, 'frontier models remain present and selectable');
assert.doesNotMatch(
  pickerWithHint,
  /is-disabled[^>]*>[\s\S]*?Claude Opus 5\.6/,
  'frontier models are never locked or disabled'
);

const pickerWithoutHint = renderToStaticMarkup(
  <ModelPickerPopover
    providers={agentProviders}
    models={fxModels}
    activeProviderId="fx"
    onActiveProviderChange={noop}
    search=""
    onSearchChange={noop}
    selectedModelId="fx:anthropic/claude-sonnet-5.6"
    onSelect={noop}
  />
);
assert.doesNotMatch(pickerWithoutHint, /data-testid="model-picker-durango-credits-hint"/);
assert.doesNotMatch(pickerWithoutHint, /data-testid="model-value-badge-/);

console.log('test-durango-credits-onramp.tsx passed');
