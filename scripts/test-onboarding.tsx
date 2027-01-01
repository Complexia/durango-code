// First-download onboarding: provider detection ordering, active-subscription
// default model selection, store hydration migration, createThread default
// model inheritance, and OnboardingModal markup.
//
//   bun scripts/test-onboarding.tsx
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  claudeCodeCliModelId,
  defaultAgentModelId,
  fallbackAgentModels,
  type AgentModel,
} from '../src/agentCatalog';
import type { DetectedProviderItem } from '../src/app/appTypes';
import {
  confirmProviderSignIn,
  mergeProviderDetection,
  getDetectedProviders,
  pickDefaultModelForProviders,
  resolveOnboardingCompletedOnMerge,
} from '../src/app/onboarding';
import { OnboardingModal, OnboardingSettingsHint } from '../src/app/OnboardingModal';
import { useOrionStore, type OrionState } from '../src/store';
import { mergePersistedState } from '../src/store/persistence';

const makeProvider = (
  id: string,
  label: string,
  {
    installed = true,
    enabled = true,
    authenticated = false,
  }: { installed?: boolean; enabled?: boolean; authenticated?: boolean | null } = {}
): DetectedProviderItem => ({
  id,
  label,
  command: id === 'antigravity' ? 'agy' : id,
  enabled,
  installed,
  path: installed ? `/usr/local/bin/${id}` : null,
  auth: {
    authenticated: installed ? authenticated : false,
    status: !installed
      ? 'missing'
      : authenticated === true
        ? 'authenticated'
        : authenticated === false
          ? 'unauthenticated'
          : 'unknown',
    label: !installed
      ? 'Not installed'
      : authenticated === true
        ? 'Authenticated'
        : 'Not authenticated',
  },
});

// 1. Fresh install vs upgrading user hydration rules.
assert.equal(resolveOnboardingCompletedOnMerge(undefined), false, 'fresh install shows onboarding');
assert.equal(resolveOnboardingCompletedOnMerge(null), false, 'null persisted state shows onboarding');
assert.equal(
  resolveOnboardingCompletedOnMerge({ projects: [] }),
  true,
  'existing pre-onboarding store skips onboarding on upgrade'
);
assert.equal(
  resolveOnboardingCompletedOnMerge({ onboardingCompleted: false }),
  false,
  'explicit false keeps onboarding open until completed'
);
assert.equal(
  resolveOnboardingCompletedOnMerge({ onboardingCompleted: true }),
  true,
  'explicit true stays completed'
);

// 2. mergePersistedState handles onboardingCompleted and defaultModelId upgrades.
const currentBase = useOrionStore.getState();
const freshMerged = mergePersistedState(undefined, currentBase);
assert.equal(freshMerged.onboardingCompleted, false);
assert.equal(freshMerged.defaultModelId, null);

const upgradeMerged = mergePersistedState({ projects: [] } as Partial<OrionState>, currentBase);
assert.equal(upgradeMerged.onboardingCompleted, true);
assert.equal(upgradeMerged.defaultModelId, null);

const retiredDefaultMerged = mergePersistedState(
  { onboardingCompleted: true, defaultModelId: 'codex:gpt-5.5' } as Partial<OrionState>,
  currentBase
);
assert.equal(retiredDefaultMerged.defaultModelId, 'codex:gpt-6.1-sol');

const invalidDefaultMerged = mergePersistedState(
  { onboardingCompleted: true, defaultModelId: claudeCodeCliModelId } as Partial<OrionState>,
  currentBase
);
assert.equal(invalidDefaultMerged.defaultModelId, null);

// 3. getDetectedProviders filters to installed + enabled, authenticated first.
const sampleProviders: DetectedProviderItem[] = [
  makeProvider('grok', 'Grok', { installed: false }),
  makeProvider('antigravity', 'Antigravity', { installed: true, authenticated: false }),
  makeProvider('codex', 'Codex', { installed: true, authenticated: true }),
  makeProvider('claude', 'Claude Code', { installed: true, authenticated: false }),
  makeProvider('kimi', 'Kimi Code', { installed: true, enabled: false, authenticated: true }),
];
assert.deepEqual(
  getDetectedProviders(sampleProviders).map((provider) => provider.id),
  ['codex', 'claude', 'antigravity'],
  'only installed enabled providers returned, authenticated first then preference order'
);

// 4. pickDefaultModelForProviders prefers authenticated active subscriptions over Grok 4.7.
assert.equal(
  pickDefaultModelForProviders({
    providers: sampleProviders,
    models: fallbackAgentModels,
  }),
  'codex:gpt-6.3-astra',
  'authenticated Codex wins over unauthenticated Claude and Antigravity'
);

assert.equal(
  pickDefaultModelForProviders({
    providers: [
      makeProvider('grok', 'Grok', { installed: false }),
      makeProvider('antigravity', 'Antigravity', { installed: true, authenticated: true }),
    ],
    models: fallbackAgentModels,
  }),
  'antigravity:gemini-4-neon',
  'Antigravity-only user defaults to Gemini 4 Neon'
);

assert.equal(
  pickDefaultModelForProviders({
    providers: [
      makeProvider('claude', 'Claude Code', { installed: true, authenticated: true }),
      makeProvider('codex', 'Codex', { installed: true, authenticated: true }),
      makeProvider('antigravity', 'Antigravity', { installed: true, authenticated: true }),
    ],
    models: fallbackAgentModels,
  }),
  'claude:claude-fable-5-1',
  'Claude is picked first when Claude, Codex, and Antigravity are all active'
);

assert.equal(
  pickDefaultModelForProviders({
    providers: [
      makeProvider('grok', 'Grok', { installed: false }),
      makeProvider('codex', 'Codex', { installed: true, authenticated: false }),
    ],
    models: fallbackAgentModels,
  }),
  'codex:gpt-6.3-astra',
  'installed unauthenticated provider still wins over uninstalled Grok'
);

assert.equal(
  pickDefaultModelForProviders({
    providers: [
      makeProvider('grok', 'Grok', { installed: true, authenticated: true }),
    ],
    models: fallbackAgentModels,
  }),
  'grok:grok-4.7',
  'Grok-only user still defaults to Grok 4.7'
);

assert.equal(
  pickDefaultModelForProviders({
    providers: [
      makeProvider('grok', 'Grok', { installed: false }),
      makeProvider('claude', 'Claude Code', { installed: false }),
    ],
    models: fallbackAgentModels,
  }),
  null,
  'returns null when no provider is installed'
);

// Never picks the Claude Code CLI pseudo-model as default.
const cliOnlyClaudeModels: AgentModel[] = [
  {
    id: claudeCodeCliModelId,
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Code CLI',
    slug: 'claude-code-cli',
    available: true,
  },
  {
    id: 'codex:gpt-6.1-sol',
    providerId: 'codex',
    providerLabel: 'Codex',
    label: 'GPT-6.1 Sol',
    slug: 'gpt-6.1-sol',
    available: true,
  },
];
assert.equal(
  pickDefaultModelForProviders({
    providers: [
      makeProvider('claude', 'Claude Code', { installed: true, authenticated: true }),
      makeProvider('codex', 'Codex', { installed: true, authenticated: true }),
    ],
    models: cliOnlyClaudeModels,
  }),
  'codex:gpt-6.1-sol',
  'skips claude-code-cli pseudo-model when choosing default'
);

// Fallback to model availability before provider detection completes.
const availabilityModels: AgentModel[] = fallbackAgentModels.map((model) => ({
  ...model,
  available: model.providerId === 'antigravity',
}));
assert.equal(
  pickDefaultModelForProviders({
    providers: null,
    models: availabilityModels,
  }),
  'antigravity:gemini-4-neon',
  'uses available models when detection has not completed yet'
);

// 5. createThread uses store defaultModelId instead of hardcoded grok:grok-4.7.
useOrionStore.setState({
  threads: [],
  transcripts: {},
  selectedThreadId: null,
  paneThreadIds: [],
  defaultModelId: 'codex:gpt-6.1-sol',
});
const firstThreadId = useOrionStore.getState().createThread('proj-1', 'First thread', { select: false });
const firstThread = useOrionStore.getState().threads.find((thread) => thread.id === firstThreadId);
assert.equal(firstThread?.modelId, 'codex:gpt-6.1-sol', 'first thread uses detected defaultModelId');

useOrionStore.setState({
  threads: [],
  transcripts: {},
  selectedThreadId: null,
  paneThreadIds: [],
  defaultModelId: null,
});
const fallbackThreadId = useOrionStore.getState().createThread('proj-2', 'Fallback thread', { select: false });
const fallbackThread = useOrionStore.getState().threads.find((thread) => thread.id === fallbackThreadId);
assert.equal(fallbackThread?.modelId, defaultAgentModelId, 'falls back to defaultAgentModelId when unset');

// 6. OnboardingModal markup: loading, detected providers, empty state, and bottom-left settings hint.
const noop = () => {};
const loadingHtml = renderToStaticMarkup(
  <OnboardingModal
    providers={null}
    checking={true}
    authenticatingProviderId={null}
    onAuthenticateProvider={noop}
    onRecheck={noop}
    onOpenProviderSettings={noop}
    onContinue={noop}
    onDismiss={noop}
  />
);
assert.match(loadingHtml, /data-testid="onboarding-loading"/);
assert.match(loadingHtml, /Welcome to Durango Code/);
assert.match(loadingHtml, /data-testid="onboarding-done"/);
assert.doesNotMatch(loadingHtml, /Continue/);

const detectedHtml = renderToStaticMarkup(
  <OnboardingModal
    providers={[
      makeProvider('claude', 'Claude Code', { installed: true, authenticated: true }),
      makeProvider('codex', 'Codex', { installed: true, authenticated: false }),
      makeProvider('antigravity', 'Antigravity', { installed: true, authenticated: false }),
      makeProvider('grok', 'Grok', { installed: false }),
    ]}
    checking={false}
    authenticatingProviderId={null}
    onAuthenticateProvider={noop}
    onRecheck={noop}
    onOpenProviderSettings={noop}
    onContinue={noop}
    onDismiss={noop}
  />
);
assert.match(detectedHtml, /data-testid="onboarding-provider-claude"/);
assert.match(detectedHtml, /data-testid="onboarding-provider-codex"/);
assert.match(detectedHtml, /data-testid="onboarding-provider-antigravity"/);
assert.doesNotMatch(detectedHtml, /data-testid="onboarding-provider-grok"/);
assert.match(detectedHtml, /data-testid="onboarding-provider-status-claude"[^>]*>.*Authenticated/);
assert.match(detectedHtml, /data-testid="onboarding-provider-auth-codex"[^>]*>Authenticate</);
assert.match(detectedHtml, /data-testid="onboarding-provider-auth-antigravity"[^>]*>Authenticate</);

// Outdated CLIs offer an update; one that can't sign in as installed offers only that.
const versionItem = (id: string, versions: object) =>
  ({ id, label: id, command: id, enabled: true, installed: true, status: 'available', ...versions }) as never;
const outdatedHtml = renderToStaticMarkup(
  <OnboardingModal
    providers={[
      makeProvider('claude', 'Claude Code', { installed: true, authenticated: false }),
      makeProvider('codex', 'Codex', { installed: true, authenticated: false }),
      makeProvider('kimi', 'Kimi Code', { installed: true, authenticated: false }),
      makeProvider('grok', 'Grok', { installed: true, authenticated: false }),
    ]}
    providerVersions={[
      versionItem('claude', { currentVersion: '2.1.20', latestVersion: '2.1.358', updateAvailable: true, updateRequired: true }),
      versionItem('codex', { currentVersion: null, latestVersion: '0.180.0', updateAvailable: false, updateRequired: true }),
      versionItem('kimi', { currentVersion: '1.0.0', latestVersion: '1.0.1', updateAvailable: true, updateRequired: false }),
      versionItem('grok', { currentVersion: '1.0.0', latestVersion: '1.0.0', updateAvailable: false, updateRequired: false }),
    ]}
    checking={false}
    authenticatingProviderId={null}
    onAuthenticateProvider={noop}
    onUpdateProvider={noop}
    onRecheck={noop}
    onOpenProviderSettings={noop}
    onContinue={noop}
    onDismiss={noop}
  />
);
assert.match(outdatedHtml, /onboarding-provider-version-claude"[^>]*>2\.1\.20 · Outdated</);
assert.match(outdatedHtml, /onboarding-provider-update-claude"[^>]*>Update</);
assert.doesNotMatch(outdatedHtml, /onboarding-provider-auth-claude"/);
assert.match(outdatedHtml, /onboarding-provider-version-codex"[^>]*>Needs an update</);
assert.match(outdatedHtml, /onboarding-provider-update-codex"/);
assert.match(outdatedHtml, /onboarding-provider-version-kimi"[^>]*>1\.0\.0 · Update available</);
assert.match(outdatedHtml, /onboarding-provider-update-kimi"/);
assert.match(outdatedHtml, /onboarding-provider-auth-kimi"[^>]*>Authenticate</);
assert.doesNotMatch(outdatedHtml, /onboarding-provider-update-grok"/);
assert.match(outdatedHtml, /onboarding-provider-version-grok"[^>]*>1\.0\.0</);

const claudeRow = makeProvider('claude', 'Claude Code', {});
const codexRow = makeProvider('codex', 'Codex', {});
const signedIn = confirmProviderSignIn({ checkedAt: '', providers: [claudeRow, codexRow] }, 'claude');
assert.equal(signedIn?.providers[0].auth.authenticated, true);
assert.equal(signedIn?.providers[1].auth.authenticated, false);
const uncertain = makeProvider('claude', 'Claude Code', { authenticated: null });
const afterFocus = mergeProviderDetection(signedIn, { checkedAt: '', providers: [uncertain, codexRow] });
assert.equal(afterFocus.providers[0].auth.authenticated, true);
assert.equal(mergeProviderDetection(afterFocus, { checkedAt: '', providers: [claudeRow] }).providers[0].auth.authenticated, false);
assert.equal(mergeProviderDetection(afterFocus, {
  checkedAt: '', providers: [{ ...uncertain, path: '/new/claude' }],
}).providers[0].auth.authenticated, null);

const localHtml = renderToStaticMarkup(
  <OnboardingModal
    providers={[{ ...claudeRow, currentVersion: '2.1.358' }, { ...codexRow, currentVersion: null, packageVersion: '0.100.0' }]}
    checking={false}
    authenticatingProviderId={null}
    onAuthenticateProvider={noop}
    onUpdateProvider={noop}
    onRecheck={noop}
    onOpenProviderSettings={noop}
    onContinue={noop}
    onDismiss={noop}
  />
);
assert.match(localHtml, /2\.1\.358/);
assert.match(localHtml, /0\.100\.0 · Version check failed/);
assert.match(localHtml, /onboarding-provider-update-codex/);
assert.match(localHtml, /onboarding-provider-auth-codex/);

const updatingHtml = renderToStaticMarkup(
  <OnboardingModal
    providers={[makeProvider('claude', 'Claude Code', { installed: true, authenticated: false })]}
    providerVersions={[versionItem('claude', { currentVersion: '0.2.30', updateRequired: true })]}
    checking={false}
    authenticatingProviderId={null}
    updatingProviderId="claude"
    updatesRunning
    updateProgress={{ status: 'running', phase: 'downloading', percent: 35 }}
    onCancelUpdate={noop}
    onAuthenticateProvider={noop}
    onUpdateProvider={noop}
    onRecheck={noop}
    onOpenProviderSettings={noop}
    onContinue={noop}
    onDismiss={noop}
  />
);
assert.match(updatingHtml, /Downloading 35%/);
assert.match(updatingHtml, /onboarding-provider-stop-claude"[^>]*>Stop</);
assert.doesNotMatch(updatingHtml, /onboarding-provider-(?:update|auth)-claude"|disabled=""/);

const emptyHtml = renderToStaticMarkup(
  <OnboardingModal
    providers={[makeProvider('grok', 'Grok', { installed: false })]}
    checking={false}
    authenticatingProviderId={null}
    onAuthenticateProvider={noop}
    onRecheck={noop}
    onOpenProviderSettings={noop}
    onContinue={noop}
    onDismiss={noop}
  />
);
assert.match(emptyHtml, /data-testid="onboarding-empty"/);
assert.match(emptyHtml, /Open Provider Settings/);

const hintHtml = renderToStaticMarkup(
  <OnboardingSettingsHint onOpenProviderSettings={noop} onDismiss={noop} />
);
assert.match(hintHtml, /data-testid="onboarding-settings-hint"/);
assert.match(hintHtml, /Settings → Providers/);
assert.match(hintHtml, /data-testid="onboarding-settings-hint-dismiss"[^>]*>Got it</);

console.log('test-onboarding.tsx passed');
