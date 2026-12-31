import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  agentProviders,
  defaultAgentModelId,
  fallbackAgentModels,
  findAgentModel,
  type AgentModel,
} from '../src/agentCatalog';
import {
  buildGeneralInstructionsContext,
  buildSubagentThreadTitle,
  formatScopedInstructionsBody,
  formatSubagentRoleLabel,
  resolveScopedInstructions,
} from '../src/app/promptContext';
import { InstructionsSetting } from '../src/app/InstructionsSetting';
import { defaultInstructionsSettings, useOrionStore, type InstructionsSettings } from '../src/store';
import {
  instructionRequest, mergeInstructions, resolveInstructionConflict, selectInstructionProfile, sharedFields, stageInstructionWrite,
} from '../src/app/instructionSync';
import { mergePersistedState, persistedSettingsOf } from '../src/store/persistence';

const neon: AgentModel = {
  id: 'antigravity:gemini-4-neon',
  providerId: 'antigravity',
  providerLabel: 'Antigravity',
  label: 'Gemini 4 Neon',
  slug: 'gemini-4-neon',
};

const flash: AgentModel = {
  id: 'antigravity:gemini-3.8-flash',
  providerId: 'antigravity',
  providerLabel: 'Antigravity',
  label: 'Gemini 3.8 Flash',
  slug: 'gemini-3.8-flash',
};

const claudeOpus: AgentModel = {
  id: 'claude:claude-opus-5-5',
  providerId: 'claude',
  providerLabel: 'Claude',
  label: 'Claude Opus 5.5',
  slug: 'claude-opus-5-5',
};

// 1. Empty settings produce nothing.
assert.equal(
  buildGeneralInstructionsContext(resolveScopedInstructions(defaultInstructionsSettings, neon)),
  ''
);

// 2. Global-only keeps the exact historical wording with no extra headers.
const globalOnly: InstructionsSettings = {
  ...defaultInstructionsSettings,
  generalInstructions: 'Use bun instead of npm.',
};
const globalResolved = resolveScopedInstructions(globalOnly, neon);
assert.equal(formatScopedInstructionsBody(globalResolved), 'Use bun instead of npm.');
const globalContext = buildGeneralInstructionsContext(globalResolved);
assert.match(globalContext, /apply to every agent session run through Durango Code/);
assert.doesNotMatch(globalContext, /\[Provider instructions|\[Model instructions/);

// 3. String overload stays backward compatible.
assert.equal(buildGeneralInstructionsContext('Use bun instead of npm.'), globalContext);

// 4. Provider + model instructions layer cleanly on top of global.
const layered: InstructionsSettings = {
  ...defaultInstructionsSettings,
  generalInstructions: 'Use bun.',
  providerInstructions: {
    antigravity: 'Keep summaries concise.',
    claude: 'Prefer small diffs.',
  },
  modelInstructions: {
    'antigravity:gemini-4-neon': 'Skip internal function names in final recaps.',
  },
};

const neonBody = formatScopedInstructionsBody(resolveScopedInstructions(layered, neon));
assert.equal(
  neonBody,
  [
    'Use bun.',
    '[Provider instructions — Antigravity]\nKeep summaries concise.',
    '[Model instructions — Gemini 4 Neon]\nSkip internal function names in final recaps.',
  ].join('\n\n')
);

const neonContext = buildGeneralInstructionsContext(resolveScopedInstructions(layered, neon));
assert.match(neonContext, /provider- and model-specific sections layer on top of general ones/);
assert.match(neonContext, /\[Provider instructions — Antigravity\]/);
assert.match(neonContext, /\[Model instructions — Gemini 4 Neon\]/);

// 5. Sibling model in the same provider inherits global + provider, NOT neon's model instructions.
const flashBody = formatScopedInstructionsBody(resolveScopedInstructions(layered, flash));
assert.equal(
  flashBody,
  ['Use bun.', '[Provider instructions — Antigravity]\nKeep summaries concise.'].join('\n\n')
);

// 6. Different provider gets its own provider instructions, not Antigravity's.
const opusBody = formatScopedInstructionsBody(resolveScopedInstructions(layered, claudeOpus));
assert.equal(
  opusBody,
  ['Use bun.', '[Provider instructions — Claude]\nPrefer small diffs.'].join('\n\n')
);

// 7. Model-only (without global or provider) still emits a valid context block.
const modelOnly: InstructionsSettings = {
  ...defaultInstructionsSettings,
  generalInstructions: '   ',
  providerInstructions: { antigravity: '  ' },
  modelInstructions: { 'antigravity:gemini-4-neon': 'High-level recap only.' },
};
const modelOnlyContext = buildGeneralInstructionsContext(resolveScopedInstructions(modelOnly, neon));
assert.match(modelOnlyContext, /^\[Orion general instructions\]/);
assert.match(modelOnlyContext, /\[Model instructions — Gemini 4 Neon\]\nHigh-level recap only\./);
assert.doesNotMatch(modelOnlyContext, /\[Provider instructions/);

// 8. Subagent fallback titles format freeform roles cleanly without orchestrationRoleMeta.
assert.equal(formatSubagentRoleLabel('reviewer'), 'Reviewer');
assert.equal(formatSubagentRoleLabel('code_reviewer'), 'Code reviewer');
assert.equal(formatSubagentRoleLabel('code-review'), 'Code review');
assert.equal(formatSubagentRoleLabel('computerUse'), 'Computer use');
assert.equal(formatSubagentRoleLabel('QA Engineer'), 'QA Engineer');
assert.equal(formatSubagentRoleLabel('   '), null);
assert.equal(
  buildSubagentThreadTitle({ title: 'Audit auth flow', role: 'reviewer', prompt: 'Check auth' }, 'GPT-6.1 Sol'),
  'Audit auth flow'
);
assert.equal(
  buildSubagentThreadTitle({ role: 'code_reviewer', prompt: 'Check the diff for regressions' }, 'GPT-6.1 Sol'),
  'Code reviewer: Check the diff for regressions'
);
assert.equal(
  buildSubagentThreadTitle({ prompt: 'Investigate flaky tests' }, 'GPT-6.1 Sol'),
  'GPT-6.1 Sol: Investigate flaky tests'
);

// 9. UI renders without any native <select> element and shows configured scope pills.
const modelGroups = agentProviders
  .filter((provider) => provider.id === 'claude' || provider.id === 'antigravity')
  .map((provider) => ({
    provider,
    models: [
      ...fallbackAgentModels.filter((model) => model.providerId === provider.id),
      ...(provider.id === 'antigravity' ? [neon] : []),
    ],
  }));

const markup = renderToStaticMarkup(
  <InstructionsSetting
    settings={layered}
    modelGroups={modelGroups}
    onChangeMachine={() => {}}
    onResolve={() => {}}
    onChangeGlobal={() => {}}
    onChangeProvider={() => {}}
    onChangeModel={() => {}}
  />
);
assert.doesNotMatch(markup, /<select\b/i, 'must use custom Tailwind dropdown, never <select>');
assert.match(markup, /aria-haspopup="listbox"/);
assert.match(markup, /All models/);
assert.match(markup, /All Antigravity/);
assert.match(markup, /Gemini 4 Neon/);
assert.match(markup, /All Claude/);
assert.match(markup, /Use bun\./);

// 9b. The Claude Code CLI terminal can carry its own model instructions: it is
// listed with the Claude models and its saved text resolves for terminal runs.
const cliModel = fallbackAgentModels.find((model) => model.id === 'claude:claude-code-cli');
assert.ok(cliModel, 'Claude Code CLI model is in the catalog');
const withCli: InstructionsSettings = {
  ...layered,
  modelInstructions: { ...layered.modelInstructions, 'claude:claude-code-cli': 'Terminal only.' },
};
const cliMarkup = renderToStaticMarkup(
  <InstructionsSetting
    settings={withCli}
    modelGroups={modelGroups}
    onChangeMachine={() => {}}
    onResolve={() => {}}
    onChangeGlobal={() => {}}
    onChangeProvider={() => {}}
    onChangeModel={() => {}}
  />
);
assert.match(cliMarkup, /Claude Code CLI/);
assert.doesNotMatch(cliMarkup, /<select\b/i);
const cliBody = formatScopedInstructionsBody(
  resolveScopedInstructions(withCli, {
    id: 'claude:claude-code-cli',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Code CLI',
  })
);
assert.match(cliBody, /\[Model instructions — Claude Code CLI\]\nTerminal only\./);

// 10. Store actions update and prune scoped instructions without clobbering sibling scopes.
const store = useOrionStore.getState();
store.setGeneralInstructions('Use bun.');
store.setProviderInstructions('antigravity', 'Be brief.');
store.setModelInstructions('antigravity:gemini-4-neon', 'Skip function names.');

let next = useOrionStore.getState().instructionsSettings;
assert.equal(next.generalInstructions, 'Use bun.');
assert.equal(next.providerInstructions?.antigravity, 'Be brief.');
assert.equal(next.modelInstructions?.['antigravity:gemini-4-neon'], 'Skip function names.');

// Clearing a provider/model scope removes its key while leaving other scopes intact.
store.setProviderInstructions('antigravity', '');
next = useOrionStore.getState().instructionsSettings;
assert.equal('antigravity' in (next.providerInstructions ?? {}), false);
assert.equal(next.generalInstructions, 'Use bun.');
assert.equal(next.modelInstructions?.['antigravity:gemini-4-neon'], 'Skip function names.');

store.setModelInstructions('antigravity:gemini-4-neon', '');
next = useOrionStore.getState().instructionsSettings;
assert.equal('antigravity:gemini-4-neon' in (next.modelInstructions ?? {}), false);
assert.equal(next.generalInstructions, 'Use bun.');

// 11. Hydrating a legacy store migrates orchestrationSettings instructions and
// retires legacy 'orion:orchestrator' threads gracefully without data loss.
const baseState = useOrionStore.getState();
const legacyHydrated = mergePersistedState(
  {
    orchestrationSettings: {
      models: {
        mainDriver: 'claude:claude-opus-5-5',
        computerUse: 'codex:gpt-6.1-sol',
        exploring: 'claude:claude-haiku-5-5',
        implementation: 'codex:gpt-6.1-sol',
        imageVideoGen: 'grok:grok-4.7',
      },
      generalInstructions: 'Always verify with tests.',
      providerInstructions: {
        claude: 'Keep patches focused.',
        orion: 'Should be dropped.',
      },
      modelInstructions: {
        'claude:claude-sonnet-5': 'Retired id upgrades to successor.',
        'antigravity:gemini-4-neon': 'Keep recaps short.',
        'orion:orchestrator': 'Should be dropped.',
      },
    },
    threads: [
      {
        id: 't-legacy-orch',
        projectId: 'p1',
        title: 'Old orchestrator thread',
        status: 'idle',
        createdAt: '2026-01-01T00:00:00.000Z',
        modelId: 'orion:orchestrator',
        messages: [],
      },
      {
        id: 't-normal',
        projectId: 'p1',
        title: 'Normal thread',
        status: 'idle',
        createdAt: '2026-01-01T00:00:00.000Z',
        modelId: 'codex:gpt-6.1-sol',
        messages: [],
      },
    ],
  },
  baseState
);

assert.equal('orchestrationSettings' in legacyHydrated, false, 'legacy orchestrationSettings key is removed on hydration');
assert.equal(legacyHydrated.instructionsSettings.generalInstructions, 'Always verify with tests.');
assert.deepEqual(legacyHydrated.instructionsSettings.providerInstructions, {
  claude: 'Keep patches focused.',
});
assert.deepEqual(legacyHydrated.instructionsSettings.modelInstructions, {
  'claude:claude-sonnet-5-5': 'Retired id upgrades to successor.',
  'antigravity:gemini-4-neon': 'Keep recaps short.',
});
assert.equal(
  legacyHydrated.threads.find((t) => t.id === 't-legacy-orch')?.modelId,
  'claude:claude-opus-5-5',
  'legacy orion:orchestrator thread migrates to previously saved mainDriver'
);
assert.equal(
  legacyHydrated.threads.find((t) => t.id === 't-normal')?.modelId,
  'codex:gpt-6.1-sol',
  'non-orchestrator threads keep their modelId untouched'
);

// 11b. Retired mainDriver upgrades to its successor; invalid/missing mainDriver falls back to defaultAgentModelId.
const retiredDriverHydrated = mergePersistedState(
  {
    orchestrationSettings: {
      models: { mainDriver: 'claude:claude-sonnet-5' },
      generalInstructions: '',
    },
    threads: [
      {
        id: 't-retired-driver',
        projectId: 'p1',
        title: 'Retired main driver',
        status: 'idle',
        createdAt: '2026-01-01T00:00:00.000Z',
        modelId: 'orion:orchestrator',
        messages: [],
      },
    ],
  },
  baseState
);
assert.equal(
  retiredDriverHydrated.threads.find((t) => t.id === 't-retired-driver')?.modelId,
  'claude:claude-sonnet-5-5'
);

for (const badMainDriver of [undefined, 'orion:orchestrator', 'claude:claude-code-cli', 'unknown:model']) {
  const fallbackHydrated = mergePersistedState(
    {
      ...(badMainDriver !== undefined ? { orchestrationSettings: { models: { mainDriver: badMainDriver } } } : {}),
      threads: [
        {
          id: 't-fallback',
          projectId: 'p1',
          title: 'Fallback thread',
          status: 'idle',
          createdAt: '2026-01-01T00:00:00.000Z',
          modelId: 'orion:orchestrator',
          messages: [],
        },
      ],
    },
    baseState
  );
  assert.equal(
    fallbackHydrated.threads.find((t) => t.id === 't-fallback')?.modelId,
    defaultAgentModelId,
    `invalid mainDriver (${String(badMainDriver)}) falls back to defaultAgentModelId`
  );
}

// 11c. Runtime model lookup also falls back cleanly for any unmigrated 'orion:orchestrator' id.
assert.equal(
  fallbackAgentModels.some((model) => model.id === 'orion:orchestrator'),
  false,
  'orion:orchestrator is removed from the fallback catalog'
);
assert.equal(findAgentModel(fallbackAgentModels, 'orion:orchestrator')?.id, defaultAgentModelId);

// Cached accounts and machine-only rules never travel with shared settings.
const local = { ...layered, machineInstructions: 'Use pacman.' };
const body = formatScopedInstructionsBody(resolveScopedInstructions(local, neon));
assert.ok(body.indexOf('Use bun.') < body.indexOf('Use pacman.'));
assert.ok(body.indexOf('Use pacman.') < body.indexOf('[Provider instructions'));
assert.ok(body.includes('Use pacman.'));
const upload = instructionRequest(local);
assert.equal(upload.revision, 0);
assert.ok(upload.fields);
assert.equal(JSON.stringify(upload).includes('pacman'), false);
const initial = { revision: 1, fields: upload.fields };
const second = mergeInstructions({ ...defaultInstructionsSettings, machineInstructions: 'Use brew.' }, initial);
assert.deepEqual(sharedFields(second), upload.fields);
assert.equal(second.machineInstructions, 'Use brew.');
assert.deepEqual(instructionRequest(second), { revision: 1 });
const fromRemote = { revision: 2, fields: { ...initial.fields, global: 'Use pnpm.' } };
const edited = { ...second, providerInstructions: { ...second.providerInstructions, codex: 'Test.' } };
const combined = mergeInstructions(edited, fromRemote);
assert.equal(combined.generalInstructions, 'Use pnpm.');
assert.equal(instructionRequest(combined).fields?.['provider:codex'], 'Test.');
const conflict = mergeInstructions({ ...edited, generalInstructions: 'Offline edit' }, fromRemote);
assert.deepEqual(conflict.sync?.conflicts, ['global']);
assert.equal(conflict.generalInstructions, 'Offline edit');
assert.equal(instructionRequest(conflict).fields?.global, 'Use pnpm.');
assert.equal(resolveInstructionConflict(conflict, 'global', true).generalInstructions, 'Use pnpm.');
assert.equal(instructionRequest(resolveInstructionConflict(conflict, 'global', false)).fields?.global, 'Offline edit');
assert.deepEqual(instructionRequest(mergeInstructions(second, { revision: 2, fields: {} })), { revision: 2 });
assert.deepEqual(instructionRequest({ ...second, generalInstructions: '', providerInstructions: {}, modelInstructions: {} }),
  { revision: 1, fields: {} });
const first = selectInstructionProfile({ ...baseState, instructionsSettings: local }, 'A');
assert.equal(first.instructionsSettings.machineInstructions, 'Use pacman.');
const restarted = mergePersistedState(persistedSettingsOf({ ...baseState, ...first, instructionsSettings: conflict }), baseState);
assert.equal(restarted.instructionsSettings.generalInstructions, '');
const other = selectInstructionProfile(restarted, 'B');
assert.deepEqual(instructionRequest(other.instructionsSettings), { revision: 0 });
assert.equal(other.instructionsSettings.machineInstructions, undefined);
assert.deepEqual(selectInstructionProfile(other, 'A').instructionsSettings, conflict);
assert.equal(selectInstructionProfile(first, '').instructionsSettings.generalInstructions, '');

// The server committed a new rule, but this machine cleared it and quit
// before seeing the acknowledgement. A retry must not silently revive it.
const added = { ...defaultInstructionsSettings, generalInstructions: 'Temporary' };
const submitted = stageInstructionWrite(added, sharedFields(added));
const cleared = { ...submitted, generalInstructions: '' };
const afterQuit = mergePersistedState(persistedSettingsOf({
  ...baseState, ...first, instructionsSettings: cleared,
}), baseState);
const retry = selectInstructionProfile(afterQuit, 'A').instructionsSettings;
assert.deepEqual(instructionRequest(retry), { revision: 0, fields: {} });
const recovered = mergeInstructions(retry, { revision: 1, fields: sharedFields(added) });
assert.equal(recovered.generalInstructions, '');
assert.deepEqual(recovered.sync?.conflicts, ['global']);
assert.deepEqual(instructionRequest(resolveInstructionConflict(recovered, 'global', false)), { revision: 1, fields: {} });
assert.equal(resolveInstructionConflict(recovered, 'global', true).generalInstructions, 'Temporary');

console.log('scoped instructions tests passed');
