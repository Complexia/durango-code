import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  agentModels,
  antigravityFallbackModels,
  antigravityFavoriteModelSlugs,
  antigravityReasoningEffortForModel,
  antigravityWireModelId,
  claudeModelsFromCatalog,
  claudeOneMillionContextModels,
  clearDiscoveredProviderModels,
  codexModelsFromAppServerList,
  codexModelsFromCache,
  codexReasoningEffortForModel,
  codexServiceTierForModel,
  configureAgentModelsCache,
  getAgentModels,
  groupAntigravityModelRows,
  grokModelsFromCache,
  readGrokModelsFromCaches,
  invalidateAgentModelsCache,
  listAntigravityModels,
  listCodexModels,
  listClaudeModels,
  onAgentModelsChanged,
  cursorFrontierModelSlugs,
  cursorFallbackModels,
  museFallbackModels,
  museModelsFromCatalogRows,
  openCodeFallbackModels,
  parseAntigravityModelsOutput,
  parseCursorModelsOutput,
  parseOpenCodeModelsOutput,
  resolveLegacyAntigravityModelId,
} from '../src/main/models.js';
import { commandPathCache } from '../src/main/shell-env.js';
import { validateAgentWorkspace } from '../src/main/agent-run-preflight.js';
import { buildAntigravityModelsFromAcpProbe } from '../src/main/antigravity-models-probe.js';

const grokModels = agentModels.filter((model) => model.providerId === 'grok');
assert.deepEqual(
  grokModels.map(({ slug, shortcut }) => ({ slug, shortcut })),
  [
    { slug: 'grok-4.7', shortcut: '⌘1' },
    { slug: 'grok-4.7-build-fast', shortcut: '⌘2' },
    { slug: 'grok-4.6', shortcut: '⌘3' },
    { slug: 'grok-4.5', shortcut: '⌘4' },
  ],
  'the Grok fallback should mirror `grok models`: Grok 4.7 (and its Fast variant) first, no Composer 2.5 Fast'
);

const codexModels = agentModels.filter((model) => model.providerId === 'codex');
assert.deepEqual(
  codexModels.map((model) => model.slug),
  [
    'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol',
    'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna',
  ],
  "the Codex fallback should follow Codex's own priority order"
);
assert.equal(codexReasoningEffortForModel(codexModels[0]), 'medium');
assert.equal(codexReasoningEffortForModel(codexModels[0], 'persistent'), 'persistent');
for (const model of codexModels.slice(1, 4)) {
  assert.equal(codexReasoningEffortForModel(model), 'low');
  assert.equal(codexReasoningEffortForModel(model, 'ultra'), 'ultra');
  assert.equal(codexReasoningEffortForModel(model, 'persistent'), 'low');
}
assert.equal(codexReasoningEffortForModel(
  { ...codexModels[0], reasoningEfforts: ['medium', 'high'] }, 'persistent'
), 'medium', 'live efforts override static support for Persistent');
assert.equal(
  codexReasoningEffortForModel({ slug: 'gpt-6.1-sol' }),
  'low',
  'GPT-6.1 Sol should inherit the Codex Low default'
);
assert.equal(
  codexReasoningEffortForModel({ slug: 'gpt-6.1-sol' }, 'ultra'),
  'ultra',
  'GPT-6.1 Sol should keep Ultra'
);
assert.equal(
  codexReasoningEffortForModel({ slug: 'gpt-6.1-sol' }, 'max'),
  'max',
  'GPT-6.1 Sol should keep Max'
);
assert.equal(
  codexReasoningEffortForModel({ slug: 'gpt-6-sol' }),
  'medium',
  'GPT-6 Sol should inherit the Codex Medium default like Astra'
);
assert.equal(
  codexReasoningEffortForModel({ slug: 'gpt-6-sol' }, 'ultra'),
  'ultra',
  'GPT-6 Sol should keep Ultra'
);
assert.equal(
  codexReasoningEffortForModel({ slug: 'gpt-6-luna' }, 'ultra'),
  'max',
  'GPT-6 Luna should clamp Ultra to Max since the CLI does not advertise Ultra for it'
);
assert.equal(
  codexReasoningEffortForModel({ slug: 'gpt-6-luna' }, 'max'),
  'max',
  'GPT-6 Luna should keep Max'
);
assert.equal(
  codexReasoningEffortForModel({ slug: 'gpt-5.6-sol' }),
  'low',
  'GPT-5.6 Sol should inherit the Codex Low default'
);
assert.equal(
  codexReasoningEffortForModel({ slug: 'gpt-5.6-terra' }),
  'medium',
  'GPT-5.6 Terra should inherit the Codex Medium default'
);
assert.equal(
  codexReasoningEffortForModel({ slug: 'gpt-5.6-luna' }, 'ultra'),
  'max',
  'GPT-5.6 Luna should clamp Ultra to Max'
);
assert.equal(
  codexReasoningEffortForModel({ slug: 'some-older-codex' }, 'ultra'),
  'xhigh',
  'models without Max or Ultra should step Ultra down to Extra High'
);
assert.equal(
  codexReasoningEffortForModel(
    { slug: 'gpt-6-sol', reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'high' },
    'ultra'
  ),
  'high',
  "live-catalog tiers should override the static ones when clamping"
);
assert.equal(
  codexReasoningEffortForModel({ slug: 'gpt-6-sol', reasoningEfforts: ['low', 'medium'], defaultReasoningEffort: 'low' }),
  'low',
  "a live-catalog default should win over the static default"
);

const claudeModels = agentModels.filter((model) => model.providerId === 'claude');
assert.deepEqual(
  claudeModels.map(({ slug, shortcut }) => ({ slug, shortcut })),
  [
    { slug: 'claude-fable-5-2', shortcut: '⌘1' },
    { slug: 'claude-opus-5-6', shortcut: '⌘2' },
    { slug: 'claude-sonnet-5-6', shortcut: '⌘3' },
    { slug: 'claude-haiku-5-5', shortcut: '⌘4' },
    { slug: 'claude-fable-5', shortcut: '⌘5' },
    { slug: 'claude-opus-5', shortcut: '⌘6' },
    { slug: 'claude-fable-5-1', shortcut: undefined },
    { slug: 'claude-opus-5-5', shortcut: undefined },
    { slug: 'claude-sonnet-5-5', shortcut: undefined },
    { slug: 'claude-code-cli', shortcut: undefined },
  ],
  'the Claude fallback should offer current models before older choices'
);
assert.ok(
  claudeOneMillionContextModels.has('claude-opus-5-5'),
  'Claude Opus 5.5 should advertise the 1M context window like Opus 5'
);
assert.ok(
  claudeOneMillionContextModels.has('claude-sonnet-5-5'),
  'Claude Sonnet 5.5 should advertise the 1M context window like Sonnet 5'
);
assert.ok(
  claudeOneMillionContextModels.has('claude-haiku-5-5'),
  'Claude Haiku 5.5 should advertise the 1M context window'
);

const parsed = parseCursorModelsOutput(`
Available models

auto - Auto (current, default)
gpt-5.3-codex-low - Codex 5.3 Low
cursor-grok-4.6-high-fast - Cursor Grok 4.6 Fast
composer-2.5 - Composer 2.5

Tip: use --model <id> to switch.
`);

assert.deepEqual(
  parsed.map(({ slug, label, favorite }) => ({ slug, label, favorite })),
  [
    { slug: 'auto', label: 'Auto', favorite: true },
    {
      slug: 'cursor-grok-4.6-high-fast',
      label: 'Cursor Grok 4.6 Fast',
      favorite: true,
    },
    { slug: 'composer-2.5', label: 'Composer 2.5', favorite: true },
    { slug: 'gpt-5.3-codex-low', label: 'Codex 5.3 Low', favorite: false },
  ],
  'Cursor CLI discovery should parse current rows and promote primary models above legacy rows'
);

const frontierFixture = parseCursorModelsOutput(`
gpt-5.3-codex-low - Codex 5.3 Low
gemini-3.6-flash-high - Gemini 3.6 Flash
gpt-5.6-terra-high - GPT-5.6 Terra 1M High
claude-opus-5-thinking-high - Opus 5 1M Thinking
cursor-grok-4.6-high-fast - Cursor Grok 4.6 Fast
auto - Auto (default)
future-model - Future Model
`);
assert.deepEqual(
  frontierFixture.map((model) => model.slug),
  [
    'auto',
    'cursor-grok-4.6-high-fast',
    'claude-opus-5-thinking-high',
    'gpt-5.6-terra-high',
    'gemini-3.6-flash-high',
    'gpt-5.3-codex-low',
    'future-model',
  ],
  'available frontier representatives should lead while all other CLI models retain their order'
);
assert.ok(
  cursorFrontierModelSlugs.includes('gpt-5.6-terra-high') &&
    cursorFrontierModelSlugs.includes('gemini-3.6-flash-high'),
  'the promoted Cursor set should cover current GPT and Gemini frontier families'
);

assert.ok(
  cursorFallbackModels.some(
    (model) =>
      model.slug === 'cursor-grok-4.6-high-fast' && model.label === 'Cursor Grok 4.6 Fast'
  ),
  'the authenticated-account fallback should include Cursor Grok 4.6'
);
assert.ok(
  cursorFallbackModels.some((model) => model.slug === 'claude-opus-5-thinking-high'),
  'the fallback should include Cursor Opus 5'
);
assert.ok(
  cursorFallbackModels.some((model) => model.slug === 'gpt-5.6-sol-high'),
  'the fallback should include Cursor GPT-5.6 Sol'
);

const openCodeModels = parseOpenCodeModelsOutput(`
\u001b[32mopencode/big-pickle\u001b[0m
anthropic/claude-sonnet-4-6
openai/gpt-5.6
anthropic/claude-sonnet-4-6
Error: ignored diagnostic
`);
assert.deepEqual(
  openCodeModels.map(({ id, slug, label, favorite }) => ({ id, slug, label, favorite })),
  [
    {
      id: 'opencode:opencode/big-pickle',
      slug: 'opencode/big-pickle',
      label: 'Big Pickle',
      favorite: true,
    },
    {
      id: 'opencode:anthropic/claude-sonnet-4-6',
      slug: 'anthropic/claude-sonnet-4-6',
      label: 'Claude Sonnet 4.6 (Anthropic)',
      favorite: false,
    },
    {
      id: 'opencode:openai/gpt-5.6',
      slug: 'openai/gpt-5.6',
      label: 'GPT 5.6 (OpenAI)',
      favorite: false,
    },
  ],
  'OpenCode discovery should keep every provider/model slug, remove duplicates, and disambiguate labels'
);
assert.equal(openCodeFallbackModels.length, 9, 'OpenCode should retain its built-in Zen catalog as fallback');
assert.deepEqual(
  openCodeFallbackModels.slice(0, 3).map(({ label, reasoningVariants }) => ({ label, reasoningVariants })),
  [
    { label: 'Flint 40B Free', reasoningVariants: ['low', 'medium', 'high', 'xhigh', 'max'] },
    {
      label: 'Nemotron 3.5 Super VL Free',
      reasoningVariants: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    },
    { label: 'Beam Free', reasoningVariants: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ],
  'the fallback should mirror OpenCode display names, newest-first order, and model variants'
);
assert.ok(
  !openCodeFallbackModels.some((model) => model.slug === 'anthropic/claude-sonnet-4-6'),
  'the OpenCode fallback must not advertise an unconfigured Anthropic model'
);

const verboseOpenCodeModels = parseOpenCodeModelsOutput(`
opencode/big-pickle
{
  "name": "Big Pickle",
  "release_date": "2025-10-17",
  "variants": {}
}
opencode/muse-spark-1.2-contributor-free
{
  "name": "Muse Spark 1.2 Free",
  "release_date": "2026-08-05",
  "variants": { "minimal": {}, "low": {}, "medium": {}, "high": {}, "xhigh": {} }
}
opencode/x-preview-f-free
{
  "name": "Ox Alpha Free (Unlimited)",
  "release_date": "2026-08-21",
  "variants": { "low": {}, "high": {}, "max": {} }
}
`);
assert.deepEqual(
  verboseOpenCodeModels.map(({ slug, label, reasoningVariants }) => ({
    slug,
    label,
    reasoningVariants,
  })),
  [
    {
      slug: 'opencode/x-preview-f-free',
      label: '0x Alpha Free (Unlimited)',
      reasoningVariants: ['low', 'high', 'max'],
    },
    {
      slug: 'opencode/muse-spark-1.2-contributor-free',
      label: 'Muse Spark 1.2 Free',
      reasoningVariants: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    },
    { slug: 'opencode/big-pickle', label: 'Big Pickle', reasoningVariants: undefined },
  ],
  'verbose discovery should use OpenCode names and variant keys and sort like its model picker'
);

const {
  extractClaudeTextFromJsonEvent,
  extractCursorTextFromJsonEvent,
  extractOpenCodeActivitiesFromJsonEvent,
  extractOpenCodeTextFromJsonEvent,
  extractSessionIdFromJsonEvent,
} = await import('../src/main/stream-adapters.js');
const cursorContext = { textSeen: false };
let cursorText = '';
for (const event of [
  { type: 'assistant', timestamp_ms: 1, message: { content: [{ type: 'text', text: 'HELLO' }] } },
  { type: 'assistant', timestamp_ms: 2, message: { content: [{ type: 'text', text: '_CURSOR' }] } },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'HELLO_CURSOR' }] } },
  { type: 'result', result: 'HELLO_CURSOR' },
]) {
  const chunk = extractCursorTextFromJsonEvent(event, cursorContext);
  if (chunk) {
    cursorText += chunk;
    cursorContext.textSeen = true;
  }
}
assert.equal(cursorText, 'HELLO_CURSOR', 'Cursor partial output and its final aggregates should render once');

assert.equal(
  extractCursorTextFromJsonEvent(
    { type: 'assistant', message: { content: [{ type: 'text', text: 'FALLBACK' }] } },
    { textSeen: false }
  ),
  'FALLBACK',
  'the final Cursor assistant aggregate should remain a fallback when no partial output arrived'
);

// Claude stream-json text extraction: streamed deltas never duplicate from
// assistant/result, while non-streamed slash command outputs (/cost, /context,
// local_command_output, or result-only turns) still render once.
const claudeStreamCtx = { textSeen: false };
let claudeStreamed = '';
for (const event of [
  { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Hello ' } } },
  { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'world' } } },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'Hello world' }] } },
  { type: 'result', subtype: 'success', is_error: false, result: 'Hello world' },
]) {
  const chunk = extractClaudeTextFromJsonEvent(event, claudeStreamCtx);
  if (chunk) {
    claudeStreamed += chunk;
    claudeStreamCtx.textSeen = true;
  }
}
assert.equal(claudeStreamed, 'Hello world', 'Claude streamed deltas must not duplicate from assistant or result');

const claudeCommandCtx = { textSeen: false };
let claudeCommandText = '';
for (const event of [
  { type: 'assistant', message: { content: [{ type: 'text', text: 'Estimated cost: $0.01' }] } },
  { type: 'result', subtype: 'success', is_error: false, result: 'Estimated cost: $0.01' },
]) {
  const chunk = extractClaudeTextFromJsonEvent(event, claudeCommandCtx);
  if (chunk) {
    claudeCommandText += chunk;
    claudeCommandCtx.textSeen = true;
  }
}
assert.equal(claudeCommandText, 'Estimated cost: $0.01', 'Claude non-streamed command output renders once from assistant');

const claudeLocalCmdCtx = { textSeen: false };
const claudeLocalCmdText = extractClaudeTextFromJsonEvent(
  { type: 'system', subtype: 'local_command_output', content: 'Compacted context.' },
  claudeLocalCmdCtx
);
assert.equal(claudeLocalCmdText, 'Compacted context.', 'Claude local_command_output renders text');

const claudeResultOnlyCtx = { textSeen: false };
assert.equal(
  extractClaudeTextFromJsonEvent(
    { type: 'result', subtype: 'success', is_error: false, result: 'Only in result' },
    claudeResultOnlyCtx
  ),
  'Only in result',
  'Claude result text renders as fallback when nothing streamed'
);

// Synthetic API error assistant + error result must emit the error text once (never doubled).
const claudeErrCtx = { textSeen: false };
let claudeErrText = '';
for (const event of [
  { type: 'assistant', error: 'rate_limit', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Rate limit reached' }] } },
  { type: 'result', subtype: 'success', is_error: true, result: 'Rate limit reached' },
]) {
  const chunk = extractClaudeTextFromJsonEvent(event, claudeErrCtx);
  if (chunk) {
    claudeErrText += chunk;
    claudeErrCtx.textSeen = true;
  }
}
assert.equal(claudeErrText, 'Rate limit reached', 'Claude synthetic error assistant + error result renders once');

// Mid-turn error after earlier streamed text gets a paragraph break.
const claudeMidErrCtx = { textSeen: false };
let claudeMidErrText = '';
for (const event of [
  { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1' } } },
  { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Partial answer.' } } },
  { type: 'result', subtype: 'success', is_error: true, result: 'API overloaded' },
]) {
  const chunk = extractClaudeTextFromJsonEvent(event, claudeMidErrCtx);
  if (chunk) {
    claudeMidErrText += chunk;
    claudeMidErrCtx.textSeen = true;
  }
}
assert.equal(claudeMidErrText, 'Partial answer.\n\nAPI overloaded', 'Mid-turn error separates cleanly from prior text');

const openCodeTextEvent = {
  type: 'text',
  sessionID: 'ses_test',
  part: { type: 'text', text: 'OPENCODE_OK' },
};
assert.equal(extractSessionIdFromJsonEvent('opencode', openCodeTextEvent), 'ses_test');
assert.equal(extractOpenCodeTextFromJsonEvent(openCodeTextEvent), 'OPENCODE_OK');
assert.deepEqual(
  extractOpenCodeActivitiesFromJsonEvent({
    type: 'tool_use',
    part: {
      type: 'tool',
      tool: 'bash',
      callID: 'call_test',
      title: 'pwd',
      state: {
        status: 'completed',
        input: { command: 'pwd' },
        output: '/tmp\n',
        metadata: { exit: 0 },
      },
    },
  }),
  [
    {
      key: 'call_test',
      type: 'command',
      title: 'Command - pwd',
      detail: 'pwd',
      status: 'done',
      input: '{\n  "command": "pwd"\n}',
      output: '/tmp',
      exitCode: 0,
    },
  ],
  'OpenCode tool events should render as completed Orion activity rows'
);

assert.equal(
  await validateAgentWorkspace('/existing', async () => ({ isDirectory: () => true })),
  null
);
assert.match(
  await validateAgentWorkspace('/missing-workspace', async () => {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  }),
  /workspace no longer exists.*start a new thread/i,
  'missing workspaces should fail before spawning a provider'
);
assert.match(
  await validateAgentWorkspace('/locked', async () => {
    throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
  }),
  /could not access.*permission denied/i,
  'workspace access failures should not be misreported as deleted workspaces'
);

console.log('Agent model catalog regression tests passed.');

// Muse: the static fallback carries Wonder (and Wonder Full) plus both tiers
// of each Spark generation, and the live catalog reader orders/dedupes the
// CLI's cached provider rows.
assert.deepEqual(
  museFallbackModels.map(({ id, slug, label, shortcut, favorite }) => ({ id, slug, label, shortcut, favorite })),
  [
    {
      id: 'muse:muse-wonder-full-1.0',
      slug: 'muse-wonder-full-1.0',
      label: 'Muse Wonder Full 1.0',
      shortcut: '⌘1',
      favorite: false,
    },
    { id: 'muse:muse-wonder-1.0', slug: 'muse-wonder-1.0', label: 'Muse Wonder 1.0', shortcut: '⌘2', favorite: true },
    { id: 'muse:muse-spark-1.3', slug: 'muse-spark-1.3', label: 'Muse Spark 1.3', shortcut: '⌘3', favorite: true },
    {
      id: 'muse:muse-spark-1.3-contributor',
      slug: 'muse-spark-1.3-contributor',
      label: 'Muse Spark 1.3 Contributor',
      shortcut: '⌘4',
      favorite: true,
    },
    { id: 'muse:muse-spark-1.2', slug: 'muse-spark-1.2', label: 'Muse Spark 1.2', shortcut: '⌘5', favorite: false },
    {
      id: 'muse:muse-spark-1.2-contributor',
      slug: 'muse-spark-1.2-contributor',
      label: 'Muse Spark 1.2 Contributor',
      shortcut: '⌘6',
      favorite: false,
    },
  ],
  'the Muse fallback should list Wonder Full, Wonder, then Spark 1.3 and 1.2 in both standard and contributor tiers'
);
assert.deepEqual(
  agentModels.filter((model) => model.providerId === 'muse').map((model) => model.slug),
  museFallbackModels.map((model) => model.slug),
  'the static agent catalog should carry the Muse fallback block'
);

const museCatalogRow = (model_id, overrides = {}) => ({
  model_id,
  display_label: model_id,
  provider_id: 'meta',
  profile_id: 'tbh',
  visibility: 'visible',
  release_date: '2026-08-05',
  display_order: null,
  is_current: false,
  is_default: false,
  ...overrides,
});

const discoveredMuse = museModelsFromCatalogRows([
  // Cached in an arbitrary order, across two provider profiles, with a
  // duplicate and a hidden row.
  museCatalogRow('muse-spark-1.2-contributor'),
  museCatalogRow('muse-spark-1.3-contributor', { release_date: '2026-09-02', is_default: true, is_current: true }),
  museCatalogRow('muse-spark-1.2'),
  museCatalogRow('muse-spark-1.3', { release_date: '2026-09-02' }),
  museCatalogRow('muse-spark-1.3', { release_date: '2026-09-02', profile_id: 'other' }),
  museCatalogRow('muse-spark-internal', { visibility: 'hidden', release_date: '2026-09-10' }),
  { model_id: '' },
  null,
]);
assert.deepEqual(
  discoveredMuse.map(({ id, slug, label, shortcut, favorite, command }) => ({ id, slug, label, shortcut, favorite, command })),
  [
    { id: 'muse:muse-spark-1.3', slug: 'muse-spark-1.3', label: 'Muse Spark 1.3', shortcut: '⌘1', favorite: true, command: 'muse' },
    {
      id: 'muse:muse-spark-1.3-contributor',
      slug: 'muse-spark-1.3-contributor',
      label: 'Muse Spark 1.3 Contributor',
      shortcut: '⌘2',
      favorite: true,
      command: 'muse',
    },
    { id: 'muse:muse-spark-1.2', slug: 'muse-spark-1.2', label: 'Muse Spark 1.2', shortcut: '⌘3', favorite: false, command: 'muse' },
    {
      id: 'muse:muse-spark-1.2-contributor',
      slug: 'muse-spark-1.2-contributor',
      label: 'Muse Spark 1.2 Contributor',
      shortcut: '⌘4',
      favorite: false,
      command: 'muse',
    },
  ],
  'Muse catalog rows should be deduped, hidden rows dropped, newest generation first with standard ahead of contributor'
);

assert.deepEqual(
  museModelsFromCatalogRows([
    museCatalogRow('muse-spark-1.2', { display_order: 1 }),
    museCatalogRow('muse-spark-1.3', { display_order: 0, release_date: '2026-09-02' }),
    museCatalogRow('muse-spark-1.3-contributor', { release_date: '2026-09-02' }),
  ]).map((model) => model.slug),
  ['muse-spark-1.3', 'muse-spark-1.2', 'muse-spark-1.3-contributor'],
  'an explicit display_order from the provider should win over release date, with unordered rows last'
);

assert.deepEqual(museModelsFromCatalogRows(undefined), [], 'a missing Muse catalog yields no models');

// Muse catalog rows carry per-model effort tiers.
assert.deepEqual(
  museModelsFromCatalogRows([
    museCatalogRow('muse-spark-1.2', {
      reasoning_effort_variants: [{ tier: 'xhigh' }, { tier: 'low' }, { tier: 'minimal' }],
    }),
  ])[0].reasoningEfforts,
  ['minimal', 'low', 'xhigh'],
  'Muse discovery should keep each model\'s effort tiers, ordered low to high'
);

// Codex: models_cache.json rows, hidden rows dropped, Codex priority order.
assert.deepEqual(
  codexModelsFromCache({
    models: [
      {
        slug: 'gpt-6-astra',
        display_name: 'GPT-6-Astra',
        priority: 2,
        visibility: 'list',
        default_reasoning_level: 'medium',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'max' }, { effort: 'ultra' }],
      },
      { slug: 'codex-auto-review', display_name: 'Codex Auto Review', priority: 0, visibility: 'hide' },
      { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', priority: 1, visibility: 'list' },
      { slug: 'gpt-6.1-sol', display_name: 'duplicate', priority: 3, visibility: 'list' },
      null,
    ],
  }).map(({ id, label, reasoningEfforts, defaultReasoningEffort, command }) => ({
    id,
    label,
    reasoningEfforts,
    defaultReasoningEffort,
    command,
  })),
  [
    { id: 'codex:gpt-6.1-sol', label: 'GPT-6.1 Sol', reasoningEfforts: undefined, defaultReasoningEffort: undefined, command: 'codex' },
    {
      id: 'codex:gpt-6-astra',
      label: 'GPT-6 Astra',
      reasoningEfforts: ['low', 'max', 'ultra'],
      defaultReasoningEffort: 'medium',
      command: 'codex',
    },
  ],
  'Codex discovery should read its model cache in priority order with per-model tiers'
);
assert.deepEqual(codexModelsFromCache(undefined), [], 'a missing Codex cache yields no models');

{
  const cached = {
    slug: 'catalog-test',
    visibility: 'list',
    supports_image_detail_original: true,
    supports_experimental_context: false,
    context_window: 272000,
    input_modalities: ['image', 'audio', 9],
    service_tiers: [{ id: 'priority', name: 'Fast', description: 'Higher usage' }],
  };
  const [row] = codexModelsFromCache({ models: [cached] });
  assert.deepEqual(row.inputModalities, ['image', 'audio']);
  assert.equal(row.supportsExperimentalContext, false);
  assert.equal(row.supportsImageDetailOriginal, true);
  assert.equal(row.contextWindow, 272000);
  assert.equal(row.codexServiceTiers[0].description, 'Higher usage');
  assert.equal(codexServiceTierForModel(row, 'priority'), 'priority');
  const [fresh] = await listCodexModels({
    fresh: true, checkAvailable: async () => true, readCache: async () => ({ models: [cached] }),
    probeLive: async () => codexModelsFromAppServerList({ data: [{
      model: cached.slug, serviceTiers: [], inputModalities: ['text', 'audio'],
      supportedReasoningEfforts: [{ reasoningEffort: 'persistent' }, { reasoningEffort: 'medium' }],
    }] }),
  });
  assert.equal(fresh.supportsImageDetailOriginal, true, 'fresh probe retains cache-only capabilities');
  assert.equal(fresh.supportsExperimentalContext, false);
  assert.deepEqual(fresh.inputModalities, ['text', 'audio']);
  assert.equal(codexServiceTierForModel(fresh, 'priority'), 'default', 'current catalog removed Fast');
  assert.equal(codexReasoningEffortForModel(fresh, 'persistent'), 'persistent');
  assert.equal(codexReasoningEffortForModel(row, 'persistent'), 'medium', 'unsupported models never force persistence');
}

// A different client can overwrite the CLI cache while Durango is running.
{
  const current = [{ slug: 'gpt-6.3-astra' }, { slug: 'gpt-6.1-sol' }];
  const previousModels = codexModelsFromCache({ models: current });
  const options = {
    checkAvailable: async () => true,
    previousModels,
    readCache: async () => ({ fetched_at: new Date().toISOString(), models: current }),
  };
  let probes = 0;
  const offline = async () => { probes++; throw new Error('timeout'); };
  assert.deepEqual(await listCodexModels({ ...options, probeLive: offline }), previousModels);
  assert.equal(probes, 0, 'matching fresh CLI cache should not start a server');
  for (const models of [current.slice(1), [{ slug: 'other' }, current[1]]]) {
    const readCache = async () => ({ fetched_at: new Date().toISOString(), models });
    for (const fresh of [false, true]) {
      const result = await listCodexModels({ ...options, readCache, fresh, probeLive: offline });
      assert.deepEqual(result, previousModels, 'a transient failure must not lose a previously discovered model');
    }
  }
  assert.equal(probes, 4, 'both smaller and same-size replacements must be verified');
  const reduced = previousModels.slice(1);
  const stale = {
    ...options, readCache: async () => ({ models: current, fetched_at: new Date(0).toISOString() }),
    probeLive: async () => reduced,
  };
  await listCodexModels({ ...options, fresh: true, probeLive: async () => previousModels });
  assert.deepEqual(await listCodexModels(stale), previousModels, 'avoid keeping an idle server alive for unchanged data');
  const now = Date.now;
  try {
    Date.now = () => now() + 31 * 60_000;
    assert.deepEqual(await listCodexModels({
      ...options, readCache: async () => { throw new SyntaxError('partial write'); }, probeLive: async () => [],
    }), previousModels, 'unreadable CLI cache plus empty live response keeps the last discovery');
    assert.deepEqual(await listCodexModels(stale), reduced, 'an expired cache must yield to confirmed live removals');
  } finally {
    Date.now = now;
  }
  assert.deepEqual(await listCodexModels({
    ...options, previousModels: [], probeLive: offline,
  }), previousModels, 'cold offline launch can still use the CLI cache');
}

// Grok: models_cache.json keyed by id in picker order.
assert.deepEqual(
  grokModelsFromCache({
    models: {
      'grok-4.7': {
        info: {
          id: 'grok-4.7',
          name: 'Grok 4.7',
          supports_reasoning_effort: true,
          reasoning_effort: 'high',
          reasoning_efforts: [
            { value: 'xhigh', default: false },
            { value: 'high', default: true },
            { value: 'low', default: false },
          ],
        },
      },
      'grok-internal': { info: { id: 'grok-internal', name: 'Internal', hidden: true } },
      'grok-4.5': { info: { id: 'grok-4.5', name: 'Grok 4.5', supports_reasoning_effort: false } },
    },
  }).map(({ id, label, shortcut, favorite, reasoningEfforts, defaultReasoningEffort }) => ({
    id,
    label,
    shortcut,
    favorite,
    reasoningEfforts,
    defaultReasoningEffort,
  })),
  [
    {
      id: 'grok:grok-4.7',
      label: 'Grok 4.7',
      shortcut: '⌘1',
      favorite: true,
      reasoningEfforts: ['low', 'high', 'xhigh'],
      defaultReasoningEffort: 'high',
    },
    {
      id: 'grok:grok-4.5',
      label: 'Grok 4.5',
      shortcut: '⌘2',
      favorite: false,
      reasoningEfforts: undefined,
      defaultReasoningEffort: undefined,
    },
  ],
  'Grok discovery should drop hidden models and keep per-model effort tiers'
);

// Claude: the current "main" lineup plus only the curated overflow models.
assert.deepEqual(
  claudeModelsFromCatalog({
    catalog: {
      config: {
        models: [
          { id: 'claude-opus-5-5', name: 'Opus 5.5', section: 'main', runtime: { effort_levels: ['low', 'max'], default_effort: 'medium' } },
          { id: 'claude-opus-4-6', name: 'Opus 4.6', section: 'overflow' },
          { id: 'claude-fable-5', name: 'Fable 5', section: 'overflow' },
          { id: 'claude-fable-5-1', name: 'Fable 5.1', section: 'main' },
        ],
      },
    },
  }).map(({ id, label, shortcut, reasoningEfforts, defaultReasoningEffort }) => ({
    id,
    label,
    shortcut,
    reasoningEfforts,
    defaultReasoningEffort,
  })),
  [
    {
      id: 'claude:claude-opus-5-5',
      label: 'Claude Opus 5.5',
      shortcut: '⌘1',
      reasoningEfforts: ['low', 'max'],
      defaultReasoningEffort: 'medium',
    },
    { id: 'claude:claude-fable-5-1', label: 'Claude Fable 5.1', shortcut: '⌘2', reasoningEfforts: undefined, defaultReasoningEffort: undefined },
    { id: 'claude:claude-fable-5', label: 'Claude Fable 5', shortcut: '⌘3', reasoningEfforts: undefined, defaultReasoningEffort: undefined },
  ],
  'Claude discovery should list the main section first and skip un-curated overflow models'
);

// Cache: the on-disk copy answers immediately, an expired one revalidates in
// the background, an empty discovery keeps the previous block, and changes
// reach listeners and the disk.
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-models-cache-'));
  const cacheFile = path.join(dir, 'agent-models-cache.json');
  const cachedCodex = { id: 'codex:gpt-cached', providerId: 'codex', providerLabel: 'Codex', label: 'Cached', slug: 'gpt-cached', command: 'rm' };
  await writeFile(cacheFile, JSON.stringify({
    version: 1, savedAt: Date.now(), providerSavedAt: { codex: Date.now() - 600_000 },
    providers: {
      codex: [cachedCodex], bogus: [cachedCodex],
      fx: [{ id: 'fx:stale', providerId: 'fx', label: 'Stale', slug: 'stale' }],
    },
  }));

  let discoveries = 0;
  let releaseDiscovery;
  const discoveryGate = new Promise((resolve) => {
    releaseDiscovery = resolve;
  });
  const freshGrok = { id: 'grok:grok-9', providerId: 'grok', providerLabel: 'Grok', label: 'Grok 9', slug: 'grok-9', command: 'grok' };
  await configureAgentModelsCache(cacheFile, {
    discoverers: {
      codex: async () => {
        discoveries += 1;
        await discoveryGate;
        return [];
      },
      grok: async () => [freshGrok],
    },
  });
  const changed = new Promise((resolve) => {
    const stop = onAgentModelsChanged((models) => {
      stop();
      resolve(models);
    });
  });

  const fromDisk = await getAgentModels();
  const fxIds = fromDisk.filter(m => m.providerId === 'fx').map(m => m.id);
  assert.equal(fxIds[0], 'fx:openai/gpt-6.3-astra');
  assert.equal(fxIds.filter(id => id.startsWith('fx:venice/text/')).length, 2);
  assert.ok(!fxIds.includes('fx:stale'), 'old fx ordering must not replace the updated fallback');
  assert.deepEqual(
    fromDisk.filter((model) => model.providerId === 'codex').map(({ id, command }) => ({ id, command })),
    [{ id: 'codex:gpt-cached', command: 'codex' }],
    'the disk cache should answer before discovery finishes, with the spawn command taken from code'
  );
  assert.equal(discoveries, 1, 'a recent disk write must not hide an expired Codex discovery');
  await getAgentModels();
  assert.equal(discoveries, 1, 'callers during a refresh should share it rather than start another');

  releaseDiscovery();
  const refreshed = await changed;
  assert.deepEqual(
    refreshed.filter((model) => ['codex', 'grok'].includes(model.providerId)).map((model) => model.id),
    ['grok:grok-9', 'codex:gpt-cached'],
    'a refresh should replace discovered providers and keep the last good block for empty ones'
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const saved = JSON.parse(await readFile(cacheFile, 'utf8'));
  assert.deepEqual(Object.keys(saved.providers).sort(), ['codex', 'grok'], 'a changed catalog should be written back to disk');

  const beforeInvalidate = discoveries;
  invalidateAgentModelsCache();
  assert.equal((await getAgentModels()).length, refreshed.length, 'an invalidated catalog should still answer immediately');
  assert.equal(discoveries, beforeInvalidate + 1, 'an invalidated background read should start one background discovery');
  await getAgentModels({ fresh: true });
  assert.equal(
    discoveries,
    beforeInvalidate + 2,
    'an explicit fresh request must supersede an in-flight non-fresh discovery so live probes (e.g. Codex) run'
  );

  // Clearing a provider's discovered catalog (logout / account switch) must
  // drop both in-memory and persisted entries so signed-out empty discovery
  // reverts to the static fallback instead of keeping stale previous-account models.
  const staleAgy = {
    id: 'antigravity:old-account-model',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Old Account Model',
    slug: 'old-account-model',
    command: 'agy',
  };
  let agyDiscovered = [staleAgy];
  await configureAgentModelsCache(cacheFile, {
    discoverers: {
      antigravity: async () => agyDiscovered,
    },
  });
  await getAgentModels({ fresh: true });
  assert.deepEqual(
    (await getAgentModels()).filter((m) => m.providerId === 'antigravity').map((m) => m.id),
    ['antigravity:old-account-model']
  );

  agyDiscovered = [];
  const afterClearEvent = new Promise((resolve) => {
    const stop = onAgentModelsChanged((models) => {
      stop();
      resolve(models);
    });
  });
  clearDiscoveredProviderModels('antigravity');
  const clearedModels = await afterClearEvent;
  assert.deepEqual(
    clearedModels.filter((m) => m.providerId === 'antigravity').map((m) => m.slug),
    antigravityFallbackModels.map((m) => m.slug),
    'clearDiscoveredProviderModels should revert immediately to the updated fallback models'
  );
  await getAgentModels({ fresh: true });
  assert.deepEqual(
    (await getAgentModels()).filter((m) => m.providerId === 'antigravity').map((m) => m.slug),
    antigravityFallbackModels.map((m) => m.slug),
    'empty signed-out discovery after clearing must stay on the fallback catalog'
  );
  let savedAfterClear;
  const clearDeadline = Date.now() + 10_000;
  do {
    await new Promise((resolve) => setTimeout(resolve, 50));
    savedAfterClear = JSON.parse(await readFile(cacheFile, 'utf8').catch(() => '{"providers":{"antigravity":{}}}'));
  } while ('antigravity' in savedAfterClear.providers && Date.now() < clearDeadline);
  assert.equal(
    'antigravity' in savedAfterClear.providers,
    false,
    'cleared provider block must also be removed from the persisted disk cache'
  );

  // Background model refreshes every 5 minutes must not re-probe Antigravity
  // until its slower provider TTL elapses, while `{ fresh: true }` and
  // `invalidateAgentModelsCache()` still trigger an immediate Antigravity probe.
  let agyCalls = 0;
  let codexCalls = 0;
  await configureAgentModelsCache(cacheFile, {
    discoverers: {
      antigravity: async () => {
        agyCalls += 1;
        return [staleAgy];
      },
      codex: async () => {
        codexCalls += 1;
        return [cachedCodex];
      },
    },
  });
  await getAgentModels({ fresh: true });
  assert.equal(agyCalls, 1, 'fresh discovery should probe Antigravity once');
  assert.equal(codexCalls, 1, 'fresh discovery should probe Codex once');

  // Advance Date.now() past the 5-minute general TTL, but well inside
  // Antigravity's 6-hour TTL: Codex refreshes in the background while
  // Antigravity is skipped.
  const realDateNow = Date.now;
  const baseNow = realDateNow();
  Date.now = () => baseNow + 10 * 60 * 1000;
  try {
    await getAgentModels();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(codexCalls, 2, 'general 5-minute TTL should still refresh fast local discoverers');
    assert.equal(agyCalls, 1, 'Antigravity should skip 5-minute background refreshes inside its 6-hour TTL');

    // Explicit fresh request still bypasses the 6-hour Antigravity TTL.
    await getAgentModels({ fresh: true });
    assert.equal(agyCalls, 2, 'explicit fresh refresh must still probe Antigravity immediately');
  } finally {
    Date.now = realDateNow;
  }

  clearDiscoveredProviderModels('codex');
  const afterSignOut = await listCodexModels({
    fresh: true, checkAvailable: async () => true, probeLive: async () => [],
    readCache: async () => ({ models: [{ slug: 'old-account-only' }] }),
  });
  assert.deepEqual(afterSignOut, [], 'a failed sign-in refresh cannot restore a previous account from disk');
  const codexClearDeadline = Date.now() + 5000;
  while (JSON.parse(await readFile(cacheFile, 'utf8')).providers.codex) {
    assert.ok(Date.now() < codexClearDeadline, 'the cleared Codex block must be removed from disk');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  await rm(dir, { recursive: true, force: true });
}

// Antigravity: current live fallback lineup (no Nov 30, 2026 deprecated models),
// updated favorites, flat `<model>-<effort>` grouping, and legacy flat id resolution.
assert.deepEqual(
  [...antigravityFavoriteModelSlugs],
  ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator-neon'],
  'Antigravity favorites should highlight Gemini 4 Neon, Gemini 4 Hydrogen, and Orchestrator (Neon)'
);
assert.deepEqual(
  antigravityFallbackModels.map(({ id, label, reasoningEfforts, defaultReasoningEffort, shortcut, favorite }) => ({
    id,
    label,
    reasoningEfforts,
    defaultReasoningEffort,
    shortcut,
    favorite,
  })),
  [
    {
      id: 'antigravity:gemini-4-neon',
      label: 'Gemini 4 Neon',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultReasoningEffort: 'high',
      shortcut: '⌘1',
      favorite: true,
    },
    {
      id: 'antigravity:gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultReasoningEffort: 'high',
      shortcut: '⌘2',
      favorite: true,
    },
    {
      id: 'antigravity:gemini-4-carbon',
      label: 'Gemini 4 Carbon',
      reasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
      shortcut: '⌘3',
      favorite: false,
    },
    {
      id: 'antigravity:gemini-helium',
      label: 'Gemini Helium',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultReasoningEffort: 'high',
      shortcut: '⌘4',
      favorite: false,
    },
    {
      id: 'antigravity:gemini-pro-orchestrator-neon',
      label: 'Orchestrator (Neon)',
      reasoningEfforts: undefined,
      defaultReasoningEffort: undefined,
      shortcut: '⌘5',
      favorite: true,
    },
    {
      id: 'antigravity:gemini-pro-orchestrator',
      label: 'Orchestrator (Carbon)',
      reasoningEfforts: undefined,
      defaultReasoningEffort: undefined,
      shortcut: '⌘6',
      favorite: false,
    },
    {
      id: 'antigravity:claude-sonnet-5-5',
      label: 'Claude Sonnet 5.5',
      reasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'high',
      shortcut: '⌘7',
      favorite: false,
    },
    {
      id: 'antigravity:claude-opus-5-5',
      label: 'Claude Opus 5.5',
      reasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'high',
      shortcut: '⌘8',
      favorite: false,
    },
  ],
  'the Antigravity fallback should carry the current live models without Nov 30 deprecated models'
);
for (const deprecated of [
  'gemini-4-argon',
  'gemini-3.8-flash',
  'claude-sonnet-4-6',
  'claude-opus-4-6-thinking',
  'gpt-oss-120b-medium',
]) {
  assert.equal(
    antigravityFallbackModels.some((model) => model.slug === deprecated),
    false,
    `Antigravity fallback must not include deprecated model ${deprecated}`
  );
}
const parsedAntigravity = parseAntigravityModelsOutput(`
Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-neon-medium\tGemini 4 Neon (Medium)
gemini-4-neon-low\tGemini 4 Neon (Low)
gemini-4-carbon-medium\tGemini 4 Carbon (Medium)
gemini-4-carbon-high\tGemini 4 Carbon (High)
gemini-4-carbon-low\tGemini 4 Carbon (Low)
gpt-oss-120b-medium\tGPT-OSS 120B (Medium)
`);
assert.deepEqual(
  parsedAntigravity.map(({ id, label, reasoningEfforts, defaultReasoningEffort }) => ({
    id,
    label,
    reasoningEfforts,
    defaultReasoningEffort,
  })),
  [
    {
      id: 'antigravity:gemini-4-neon',
      label: 'Gemini 4 Neon',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultReasoningEffort: 'high',
    },
    {
      id: 'antigravity:gemini-4-carbon',
      label: 'Gemini 4 Carbon',
      reasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'high',
    },
    {
      id: 'antigravity:gpt-oss-120b-medium',
      label: 'GPT-OSS 120B (Medium)',
      reasoningEfforts: undefined,
      defaultReasoningEffort: undefined,
    },
  ],
  'Antigravity discovery should group effort tiers per model in low→high order'
);
assert.equal(antigravityReasoningEffortForModel(parsedAntigravity[1], 'xhigh'), 'high');
assert.equal(antigravityWireModelId(parsedAntigravity[0], 'xhigh'), 'gemini-4-neon-xhigh');
assert.deepEqual(
  resolveLegacyAntigravityModelId(parsedAntigravity, 'antigravity:gemini-4-neon-xhigh'),
  { model: parsedAntigravity[0], effort: 'xhigh' }
);
assert.deepEqual(
  (() => {
    const resolved = resolveLegacyAntigravityModelId(antigravityFallbackModels, 'antigravity:gemini-3.8-flash-low');
    return resolved ? { id: resolved.model.id, effort: resolved.effort } : null;
  })(),
  { id: 'antigravity:gemini-4-carbon', effort: 'low' },
  'retired effort-suffixed Antigravity model should resolve to its successor and preserve supported effort'
);
assert.deepEqual(
  (() => {
    const resolved = resolveLegacyAntigravityModelId(antigravityFallbackModels, 'antigravity:gemini-3.8-flash-xhigh');
    return resolved ? { id: resolved.model.id, effort: resolved.effort } : null;
  })(),
  { id: 'antigravity:gemini-4-carbon', effort: 'high' },
  'retired effort-suffixed Antigravity model should clamp unsupported effort down on its successor'
);
assert.deepEqual(
  (() => {
    const resolved = resolveLegacyAntigravityModelId(antigravityFallbackModels, 'antigravity:gemini-3.8-flash');
    return resolved ? { id: resolved.model.id, effort: resolved.effort } : null;
  })(),
  { id: 'antigravity:gemini-4-carbon', effort: undefined },
  'retired base Antigravity model should resolve directly to its successor'
);
assert.equal(
  resolveLegacyAntigravityModelId(antigravityFallbackModels, 'antigravity:claude-opus-4-6-thinking')?.model.id,
  'antigravity:claude-opus-5-5'
);

// Provider description preservation across live catalogs & ACP probes.
{
  const codexWithDesc = codexModelsFromCache({
    models: [
      {
        slug: 'gpt-6.2-sol',
        display_name: 'GPT-6.2-Sol',
        description: '  Fast,\tgo-to model for coding.\n',
        visibility: 'list',
        priority: 1,
      },
      {
        slug: 'gpt-6-luna',
        display_name: 'GPT-6-Luna',
        description: '   ',
        visibility: 'list',
        priority: 2,
      },
    ],
  });
  assert.equal(codexWithDesc[0]?.description, 'Fast, go-to model for coding.');
  assert.equal('description' in (codexWithDesc[1] ?? {}), false, 'whitespace-only description is omitted');

  const claudeWithDesc = claudeModelsFromCatalog({
    catalog: {
      config: {
        models: [
          {
            id: 'claude-opus-5-5',
            name: 'Opus 5.5',
            description: 'For complex work and everyday tasks',
            section: 'main',
          },
        ],
      },
    },
  });
  assert.equal(claudeWithDesc[0]?.description, 'For complex work and everyday tasks');

  const grokWithDesc = grokModelsFromCache({
    models: {
      'grok-4.7': {
        info: {
          id: 'grok-4.7',
          name: 'Grok 4.7',
          description: 'Flagship Grok coding model.',
        },
      },
    },
  });
  assert.equal(grokWithDesc[0]?.description, 'Flagship Grok coding model.');

  const museWithDesc = museModelsFromCatalogRows([
    {
      model_id: 'muse-wonder-1.0',
      display_label: 'Muse Wonder 1.0',
      description: 'Deep reasoning Muse model.',
    },
    {
      model_id: 'muse-spark-1.3',
      display_label: 'Muse Spark 1.3',
      description: '   \n\t  ',
      short_description: '  Fast everyday Muse Spark model. ',
    },
  ]);
  assert.equal(museWithDesc[0]?.description, 'Deep reasoning Muse model.');
  assert.equal(
    museWithDesc[1]?.description,
    'Fast everyday Muse Spark model.',
    'Muse falls back to short_description when description is whitespace-only'
  );

  const cursorWithDesc = parseCursorModelsOutput(
    JSON.stringify([{ id: 'composer-2.5', label: 'Composer 2.5', description: 'Fast agentic edits.' }])
  );
  assert.equal(cursorWithDesc[0]?.description, 'Fast agentic edits.');

  const agyAcpWithDesc = buildAntigravityModelsFromAcpProbe(
    {
      configOptions: [
        {
          id: 'model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon', description: '  Live ACP Neon description\n' },
            { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          ],
        },
      ],
      models: {
        availableModels: [
          { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)', description: 'Fallback ACP description' },
          { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', description: 'Effort-specific Hydrogen description' },
          { modelId: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', description: 'Exact Hydrogen description' },
        ],
      },
    },
    new Map(),
    { fallbackGroupRows: groupAntigravityModelRows }
  );
  assert.equal(agyAcpWithDesc[0]?.description, 'Live ACP Neon description');
  assert.equal(agyAcpWithDesc[1]?.description, 'Fallback ACP description');
  assert.equal(
    agyAcpWithDesc[2]?.description,
    'Exact Hydrogen description',
    'exact Antigravity model ID description takes precedence over an earlier effort-suffixed alias'
  );

  const agyLegacyAcpWithDesc = buildAntigravityModelsFromAcpProbe(
    {
      models: {
        availableModels: [
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', description: 'Legacy ACP Neon desc' },
          { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
        ],
      },
    },
    new Map(),
    { fallbackGroupRows: groupAntigravityModelRows }
  );
  assert.equal(agyLegacyAcpWithDesc[0]?.id, 'antigravity:gemini-4-neon');
  assert.equal(agyLegacyAcpWithDesc[0]?.description, 'Legacy ACP Neon desc');

  // Codex live `model/list` parsing and cache-vs-live fallback behavior.
  const liveCodex = codexModelsFromAppServerList({
    data: [
      {
        id: 'gpt-5.6-sol',
        model: 'gpt-5.6-sol',
        displayName: 'GPT-5.6-Sol',
        description: 'Fast coding model',
        hidden: false,
        isDefault: false,
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }],
      },
      {
        id: 'gpt-6.1-sol',
        model: 'gpt-6.1-sol',
        displayName: 'GPT-6.1-Sol',
        description: 'Default ChatGPT-supported model',
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
      },
      {
        id: 'hidden-model',
        model: 'hidden-model',
        displayName: 'Hidden',
        hidden: true,
        isDefault: false,
      },
    ],
  });
  assert.deepEqual(
    liveCodex.map((m) => ({ id: m.id, label: m.label, efforts: m.reasoningEfforts })),
    [
      { id: 'codex:gpt-6.1-sol', label: 'GPT-6.1 Sol', efforts: ['medium', 'high'] },
      { id: 'codex:gpt-5.6-sol', label: 'GPT-5.6 Sol', efforts: ['low', 'medium'] },
    ],
    'codexModelsFromAppServerList must place isDefault first, filter hidden rows, and space variant labels'
  );

  let probeCount = 0;
  const fromEmptyCache = await listCodexModels({
    fresh: false,
    checkAvailable: async () => true,
    readCache: async () => {
      throw new Error('ENOENT');
    },
    probeLive: async () => {
      probeCount += 1;
      return liveCodex;
    },
  });
  assert.equal(probeCount, 1, 'missing models_cache.json must fall back to live model/list probe');
  assert.equal(fromEmptyCache[0]?.slug, 'gpt-6.1-sol');

  const fromFreshProbe = await listCodexModels({
    fresh: true,
    checkAvailable: async () => true,
    readCache: async () => ({
      models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', priority: 1 }],
    }),
    probeLive: async () => {
      probeCount += 1;
      return liveCodex;
    },
  });
  assert.equal(probeCount, 2, 'fresh discovery must prefer live model/list over stale models_cache.json');
  assert.equal(fromFreshProbe[0]?.slug, 'gpt-6.1-sol');

  // Antigravity catalog refresh confirms degraded partial responses with one retry.
  const fullAntigravity = [...antigravityFallbackModels];
  const degradedAntigravity = fullAntigravity.slice(0, Math.floor(fullAntigravity.length / 2));

  let degradedRetries = 0;
  const recovered = await listAntigravityModels({
    previousModels: fullAntigravity,
    resolveBinary: async () => '/usr/local/bin/agy',
    probe: async () => {
      degradedRetries += 1;
      return degradedRetries === 1 ? degradedAntigravity : fullAntigravity;
    },
  });
  assert.equal(degradedRetries, 2, 'degraded partial Antigravity probe must retry once');
  assert.equal(recovered.length, fullAntigravity.length, 'recovered retry catalog replaces degraded partial result');

  let confirmedDowngradeCalls = 0;
  const downgraded = await listAntigravityModels({
    previousModels: fullAntigravity,
    resolveBinary: async () => '/usr/local/bin/agy',
    probe: async () => {
      confirmedDowngradeCalls += 1;
      return degradedAntigravity;
    },
  });
  assert.equal(confirmedDowngradeCalls, 2);
  assert.equal(downgraded.length, degradedAntigravity.length, 'consistent smaller catalog is accepted after confirmation retry');

  let failedRetryCalls = 0;
  const preserved = await listAntigravityModels({
    previousModels: fullAntigravity,
    resolveBinary: async () => '/usr/local/bin/agy',
    probe: async () => {
      failedRetryCalls += 1;
      return failedRetryCalls === 1 ? degradedAntigravity : [];
    },
  });
  assert.equal(failedRetryCalls, 2);
  assert.equal(preserved.length, fullAntigravity.length, 'failed confirmation retry preserves previous full Antigravity catalog');

  // Concurrent `fresh: true` refreshes must deduplicate onto the same in-flight
  // discovery, a `fresh: true` call must supersede an in-flight `fresh: false`
  // discovery, and `invalidateAgentModelsCache()` must cancel an in-flight fresh
  // discovery so the next fresh call probes again.
  const dedupeCacheDir = await mkdtemp(path.join(os.tmpdir(), 'orion-models-dedupe-'));
  try {
    const seenFreshFlags = [];
    let releaseCurrent;
    const armGate = () =>
      new Promise((resolve) => {
        releaseCurrent = resolve;
      });
    let activeGate = armGate();
    await configureAgentModelsCache(path.join(dedupeCacheDir, 'models.json'), {
      discoverers: {
        antigravity: async ({ fresh } = {}) => {
          seenFreshFlags.push(Boolean(fresh));
          await activeGate;
          return [
            {
              id: 'antigravity:gemini-4-neon',
              providerId: 'antigravity',
              providerLabel: 'Antigravity',
              label: 'Gemini 4 Neon',
              slug: 'gemini-4-neon',
              command: 'agy',
            },
          ];
        },
      },
    });
    invalidateAgentModelsCache();
    // 1. Concurrent `fresh: true` calls share one in-flight probe.
    const p1 = getAgentModels({ fresh: true });
    const p2 = getAgentModels({ fresh: true });
    releaseCurrent();
    const [m1, m2] = await Promise.all([p1, p2]);
    assert.deepEqual(seenFreshFlags, [true], 'concurrent fresh refreshes must share one in-flight probe');
    assert.equal(m1.length, m2.length);

    // 2. `fresh: true` supersedes an in-flight `fresh: false` full discovery.
    seenFreshFlags.length = 0;
    const bgGate = armGate();
    const releaseBg = releaseCurrent;
    activeGate = bgGate;
    invalidateAgentModelsCache();
    const bgPromise = getAgentModels({ fresh: false });
    await Promise.resolve();
    const freshGate = armGate();
    const releaseFresh = releaseCurrent;
    activeGate = freshGate;
    const freshPromise = getAgentModels({ fresh: true });
    releaseBg();
    releaseFresh();
    await Promise.all([bgPromise, freshPromise]);
    assert.deepEqual(
      seenFreshFlags,
      [false, true],
      'fresh: true must supersede an in-flight fresh: false discovery instead of coalescing onto it'
    );

    // 3. `invalidateAgentModelsCache()` resets in-flight fresh tracking so a
    // subsequent fresh call starts a new probe.
    seenFreshFlags.length = 0;
    const firstFreshGate = armGate();
    const releaseFirstFresh = releaseCurrent;
    activeGate = firstFreshGate;
    invalidateAgentModelsCache();
    const invalidatedP1 = getAgentModels({ fresh: true });
    await Promise.resolve();
    invalidateAgentModelsCache();
    const secondFreshGate = armGate();
    const releaseSecondFresh = releaseCurrent;
    activeGate = secondFreshGate;
    const invalidatedP2 = getAgentModels({ fresh: true });
    releaseFirstFresh();
    releaseSecondFresh();
    await Promise.all([invalidatedP1, invalidatedP2]);
    assert.deepEqual(
      seenFreshFlags,
      [true, true],
      'invalidateAgentModelsCache must allow a new fresh probe to supersede an invalidated in-flight one'
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    await rm(dedupeCacheDir, { recursive: true, force: true }).catch(() => {});
  }
}

// Grok 2.0 unified agent-host model cache parsing & freshness preference.
{
  const unifiedModels = grokModelsFromCache({
    fetched_at: '2026-12-28T22:22:12.000Z',
    models: {
      '0000': {
        name: 'default',
        serverModelName: 'default',
        clientDisplayName: 'Auto',
        tagline: 'Balanced quality and speed, recommended for most tasks',
        supportsAgent: true,
      },
      '0001': {
        name: 'grok-4.7',
        serverModelName: 'grok-4.7',
        clientDisplayName: 'Grok 4.7',
        contextTokenLimit: 256000,
        supportsAgent: true,
        parameterDefinitions: [
          {
            id: 'reasoning_effort',
            parameterType: {
              enumParameter: {
                values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
              },
            },
          },
          {
            id: 'fast',
            parameterType: {
              booleanParameter: {
                values: [{ value: 'false' }, { value: 'true' }],
              },
            },
          },
        ],
        variants: [
          {
            isDefaultNonMaxConfig: true,
            parameterValues: [{ id: 'reasoning_effort', value: 'high' }],
            tooltipData: {
              markdownContent:
                "**Grok 4.7**<br />SpaceXAI's most powerful model, built for complex coding.<br /><br />256k context window",
            },
          },
        ],
      },
      '0002': {
        name: 'claude-opus-5-6',
        serverModelName: 'claude-opus-5-6',
        clientDisplayName: 'Claude Opus 5.6',
        contextTokenLimit: 300000,
        supportsAgent: true,
        parameterDefinitions: [
          {
            id: 'effort',
            parameterType: {
              enumParameter: {
                values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }],
              },
            },
          },
        ],
        variants: [
          {
            isDefaultNonMaxConfig: true,
            parameterValues: [{ id: 'effort', value: 'high' }],
          },
        ],
      },
      '0003': {
        name: 'non-agent-only',
        serverModelName: 'non-agent-only',
        supportsAgent: false,
      },
    },
  });
  assert.deepEqual(
    unifiedModels.map((m) => m.slug),
    ['default', 'grok-4.7', 'claude-opus-5-6'],
    'unified Grok 2.0 cache should preserve order and skip supportsAgent: false entries'
  );
  assert.equal(unifiedModels[0].label, 'Auto');
  assert.equal(unifiedModels[0].description, 'Balanced quality and speed, recommended for most tasks');
  assert.equal(unifiedModels[1].contextWindow, 256000);
  assert.equal(unifiedModels[1].description, "SpaceXAI's most powerful model, built for complex coding.");
  assert.deepEqual(unifiedModels[1].reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(unifiedModels[1].defaultReasoningEffort, 'high');
  assert.equal(unifiedModels[1].favorite, true);
  assert.equal(unifiedModels[1].grokFastSupported, true);
  assert.deepEqual(unifiedModels[2].reasoningEfforts, ['low', 'high', 'max']);
  assert.equal(unifiedModels[2].contextWindow, 300000);
  assert.equal(unifiedModels[2].grokFastSupported, undefined);

  // M7: boolean `reasoning` param must not shadow an enum `effort` param.
  const [boolAndEnum] = grokModelsFromCache({
    models: {
      '0000': {
        name: 'grok-hybrid',
        serverModelName: 'grok-hybrid',
        clientDisplayName: 'Grok Hybrid',
        supportsAgent: true,
        parameterDefinitions: [
          { id: 'reasoning', parameterType: { booleanParameter: { values: [{ value: 'false' }, { value: 'true' }] } } },
          { id: 'effort', parameterType: { enumParameter: { values: [{ value: 'low' }, { value: 'high' }] } } },
        ],
      },
    },
  });
  assert.deepEqual(boolAndEnum.reasoningEfforts, ['low', 'high'], 'boolean reasoning param must not shadow enum effort param');

  const grokHome = await mkdtemp(path.join(os.tmpdir(), 'orion-grok-cache-'));
  try {
    await mkdir(path.join(grokHome, 'agent-host'), { recursive: true });
    await writeFile(
      path.join(grokHome, 'models_cache.json'),
      JSON.stringify({
        fetched_at: '2026-11-30T18:16:55.000Z',
        models: { 'grok-legacy': { info: { id: 'grok-legacy', name: 'Legacy', context_window: 128000 } } },
      })
    );
    await writeFile(
      path.join(grokHome, 'agent-host', 'models_cache.json'),
      JSON.stringify({
        fetched_at: '2026-12-28T22:22:12.000Z',
        models: { '0000': { name: 'grok-4.7', serverModelName: 'grok-4.7', clientDisplayName: 'Grok 4.7', contextTokenLimit: 256000, supportsAgent: true } },
      })
    );
    const chosen = await readGrokModelsFromCaches({ env: { GROK_HOME: grokHome } });
    assert.deepEqual(chosen.map((m) => m.slug), ['grok-4.7'], 'fresher agent-host cache should win over stale legacy cache');
  } finally {
    await rm(grokHome, { recursive: true, force: true }).catch(() => {});
  }
}


// A clean profile can be signed in without ever having run a Claude turn.
if (process.platform !== 'win32') {
  const home = await mkdtemp(path.join(os.tmpdir(), 'claude-discovery-'));
  const original = process.env.CLAUDE_CONFIG_DIR;
  const binary = path.join(home, 'claude');
  const dir = path.join(home, 'cache/model-catalog');
  const calls = path.join(home, 'calls');
  const catalog = (id, staleAt) => JSON.stringify({
    fetchedAt: Date.now(), staleAt, catalog: { config: { models: [{ id, section: 'main' }] } },
  });
  try {
    process.env.CLAUDE_CONFIG_DIR = home;
    commandPathCache.set('claude', { path: binary, expiresAt: Date.now() + 60_000 });
    await writeFile(binary, `#!/bin/sh
set -eu
if [ "$1" = --version ]; then echo '2.1.358 (Claude Code)'; exit 0; fi
[ "$*" = "--print --output-format stream-json --input-format stream-json --verbose --no-session-persistence --strict-mcp-config --tools " ]
read -r request
echo "$request" >> "$CLAUDE_CONFIG_DIR/calls"
mkdir -p "$CLAUDE_CONFIG_DIR/cache/model-catalog"
echo '${catalog('claude-fable-5-2', Date.now() + 3600_000)}' > "$CLAUDE_CONFIG_DIR/cache/model-catalog/live.json"
`, { mode: 0o755 });
    invalidateAgentModelsCache();
    assert.deepEqual(await listClaudeModels(), [], 'passive reads never launch Claude');
    let otherCalls = 0;
    await configureAgentModelsCache(path.join(home, 'models.json'), {
      discoverers: { claude: listClaudeModels, codex: async () => { otherCalls++; return []; } },
    });
    await getAgentModels({ fresh: true });
    assert.equal(otherCalls, 1);
    await assert.rejects(readFile(calls), { code: 'ENOENT' }, 'unrelated provider refresh reads only the Claude disk cache');
    otherCalls = 0;
    const picker = await getAgentModels({ refreshClaude: true });
    assert.equal(otherCalls, 0, 'opening Claude does not force other providers');
    assert.equal(picker.find(m => m.providerId === 'claude').slug, 'claude-fable-5-2');
    assert.equal(picker.some(m => m.id === 'claude:claude-fable-5-1'), false, 'live data replaces the fallback');
    const fresh = () => listClaudeModels({ fresh: true });
    invalidateAgentModelsCache();
    await fresh();
    const requests = async () => (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(await requests(), [{ type: 'control_request', request_id: 'catalog', request: { subtype: 'initialize' } }]);
    await writeFile(path.join(dir, 'live.json'), catalog('claude-fable-5-1', 1));
    const refreshed = await Promise.all([fresh(), fresh()]);
    assert.ok(refreshed.every(rows => rows[0].slug === 'claude-fable-5-2'));
    assert.equal((await requests()).length, 2, 'stale catalog probes are shared');
    await writeFile(path.join(dir, 'live.json'), catalog('claude-fable-5-1', 1));
    await writeFile(binary, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 2.1.22; else echo bad >> "$CLAUDE_CONFIG_DIR/calls"; fi\n');
    invalidateAgentModelsCache();
    assert.equal((await fresh())[0].slug, 'claude-fable-5-1', 'failed initialization retains the readable list');
    assert.equal((await requests()).length, 2, 'legacy CLIs receive no protocol requests');
  } finally {
    commandPathCache.delete('claude');
    if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = original;
    await rm(home, { recursive: true, force: true });
  }
}

console.log('Agent model discovery and cache tests passed.');
