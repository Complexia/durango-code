// Usage view: log parsing, dedupe, attribution and API-price estimates.
//   node --no-warnings scripts/test-usage-stats.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildUsageReport, createUsageStore, latestCodexLimits, usageLogRoots } from '../src/main/usage-stats.js';
import { priceUsage, pricesForModel } from '../src/main/usage-pricing.js';
import { claudeRateLimits, configureUsageLimits, recordClaudeRateLimit } from '../src/main/usage-limits.js';
import {
  claudeWindowsFromOAuthUsage,
  codexLimitsFromWhamUsage,
  grokLimitsFromCliUsage,
  readGrokLimits,
} from '../src/main/provider-usage-limits.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-stats-'));
const roots = {
  claude: path.join(root, 'claude', 'projects'),
  codex: [path.join(root, 'codex', 'sessions'), path.join(root, 'codex', 'archived_sessions')],
  antigravity: path.join(root, 'antigravity', 'brain'),
  grok: path.join(root, 'grok', 'sessions'),
};
const now = Date.parse('2026-11-20T12:00:00Z');
const at = (hoursAgo) => new Date(now - hoursAgo * 3600_000).toISOString();
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';

const claudeCall = (id, hoursAgo, usage, extra = {}) => ({
  type: 'assistant',
  timestamp: at(hoursAgo),
  requestId: `req_${id}`,
  cwd: extra.cwd ?? '/repo',
  entrypoint: 'sdk-ts',
  isSidechain: Boolean(extra.sidechain),
  message: { id: `msg_${id}`, model: extra.model ?? 'claude-opus-5-5', usage },
});

const base = { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 0 }, output_tokens: 50, speed: 'standard' };
await fs.mkdir(path.join(roots.claude, '-repo', 'sess-a', 'subagents'), { recursive: true });
await fs.writeFile(
  path.join(roots.claude, '-repo', 'sess-a.jsonl'),
  jsonl([
    { type: 'user', timestamp: at(5), cwd: '/repo' },
    claudeCall('1', 5, { ...base, output_tokens: 10 }), // streamed: same call, partial output
    claudeCall('1', 5, base), // final line wins
    claudeCall('2', 4, { ...base, speed: 'fast' }),
    claudeCall('3', 3, base, { sidechain: true }),
    claudeCall('syn', 3, base, { model: '<synthetic>' }),
  ])
);
// A fork copies call 1 into another session: counted once, for sess-a.
await fs.writeFile(path.join(roots.claude, '-repo', 'sess-fork.jsonl'), jsonl([claudeCall('1', 5, base), claudeCall('4', 2, base)]));
await fs.writeFile(path.join(roots.claude, '-repo', 'sess-a', 'subagents', 'agent-x1.jsonl'), jsonl([claudeCall('5', 2, base)]));
await fs.mkdir(path.join(roots.claude, '-bots'), { recursive: true });
await fs.writeFile(
  path.join(roots.claude, '-bots', 'bot-sess.jsonl'),
  jsonl([claudeCall('6', 1, base, { cwd: '/Users/me/Library/Application Support/orion/bots/b1' })])
);
// Old call outside every range but 90d.
await fs.writeFile(path.join(roots.claude, '-repo', 'old.jsonl'), jsonl([claudeCall('7', 24 * 40, base)]));

const codexDir = path.join(roots.codex[0], '2026', '11', '20');
await fs.mkdir(codexDir, { recursive: true });
const limits = { primary: { used_percent: 12, window_minutes: 10080, resets_at: 1795649182 }, plan_type: 'pro', credits: { balance: '100' } };
await fs.writeFile(
  path.join(codexDir, 'rollout-2026-11-20T10-00-00-01a1f660-46e1-71e0-bf1f-0de2c27f4b7f.jsonl'),
  jsonl([
    { timestamp: at(3), type: 'session_meta', payload: { id: '01a1f660-46e1-71e0-bf1f-0de2c27f4b7f', originator: 'orion', cwd: '/repo' } },
    { timestamp: at(3), type: 'turn_context', payload: { model: 'gpt-6.2-sol' } },
    { timestamp: at(3), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 20 } }, rate_limits: limits } },
    { timestamp: at(3), type: 'token_usage_record', payload: { response_id: 'resp_1', usage: { input_tokens: 1000, cached_input_tokens: 800, cache_write_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 5 } } },
    { timestamp: at(2), type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-6.2-sol', service_tier: 'priority' } } },
    { timestamp: at(2), type: 'token_usage_record', payload: { response_id: 'resp_2', usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 40 } } },
  ])
);
// An older Codex version: cumulative token_count only (repeated totals add nothing).
await fs.writeFile(
  path.join(codexDir, 'rollout-2026-11-20T09-00-00-01a1f660-0000-71e0-bf1f-0de2c27f4b7f.jsonl'),
  jsonl([
    { timestamp: at(6), type: 'session_meta', payload: { id: '01a1f660-0000-71e0-bf1f-0de2c27f4b7f', originator: 'codex_cli_rs' } },
    { timestamp: at(6), type: 'turn_context', payload: { model: 'gpt-6-luna' } },
    { timestamp: at(6), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 10 } } } },
    { timestamp: at(6), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 10 } } } },
    { timestamp: at(5), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1500, cached_input_tokens: 400, output_tokens: 30 } } } },
  ])
);

const grokDir = path.join(roots.grok, encodeURIComponent('/repo'), 'grok-1');
await fs.mkdir(grokDir, { recursive: true });
await fs.writeFile(
  path.join(grokDir, 'usage.json'),
  JSON.stringify({
    sessionId: 'grok-1',
    turns: [
      { turnNumber: 1, endedAt: at(1), modelUsage: { 'grok-4.7-build': { inputTokens: 300, cachedReadTokens: 100, cacheCreationTokens: 0, outputTokens: 30, costUsdTicks: 25_000_000 } } },
    ],
  })
);

// Antigravity parent + child subagent transcripts.
const agyParent = 'agy-parent-1';
const agyChild = 'agy-child-1';
await fs.mkdir(path.join(roots.antigravity, agyParent, '.system_generated', 'logs'), { recursive: true });
await fs.mkdir(path.join(roots.antigravity, agyParent, '.system_generated', 'subagents'), { recursive: true });
await fs.mkdir(path.join(roots.antigravity, agyChild, '.system_generated', 'logs'), { recursive: true });
await fs.writeFile(path.join(roots.antigravity, agyParent, '.system_generated', 'subagents', `${agyChild}.json`), JSON.stringify({ state: 'SUBAGENT_STATE_DONE' }));
await fs.writeFile(
  path.join(roots.antigravity, agyParent, '.system_generated', 'logs', 'transcript.jsonl'),
  jsonl([
    { step_index: 0, type: 'USER_INPUT', created_at: at(2), content: 'hello' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: at(2), model: 'gemini-4-neon-high', input_tokens: 1000, cache_read_tokens: 5000, output_tokens: 100 },
  ])
);
await fs.writeFile(
  path.join(roots.antigravity, agyChild, '.system_generated', 'logs', 'transcript.jsonl'),
  jsonl([
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: at(1.5), model: 'gemini-3.8-flash-low', input_tokens: 400, cache_read_tokens: 600, output_tokens: 40 },
  ])
);

const cacheFile = path.join(root, 'cache.json');
const store = createUsageStore({ roots, cacheFile });
await store.scan({ force: true });
const links = new Map([['sess-a', 'thread'], ['01a1f660-46e1-71e0-bf1f-0de2c27f4b7f', 'subagent'], [agyParent, 'thread']]);
const report = buildUsageReport(store.entries(), { range: '24h', links, now });

const claude = report.providers.find((row) => row.id === 'claude');
// Calls 1, 2, 3 (sess-a), 4 (fork), 5 (subagent file), 6 (bot); not 7 (old) or synthetic.
assert.equal(claude.tokens.output, 6 * 50, 'claude output: deduplicated, last streamed line wins');
assert.equal(claude.tokens.cacheRead, 6 * 1000);
assert.equal(claude.sessions, 4, 'sess-a, sess-fork, agent x1, bot');

const codex = report.providers.find((row) => row.id === 'codex');
// New format: two responses (token_count ignored). Old format: deltas 500/10 then 1000/20.
assert.equal(codex.tokens.output, 20 + 40 + 10 + 20);
assert.equal(codex.tokens.cacheRead, 800 + 1500 + 0 + 400);
assert.equal(codex.tokens.input, 200 + 500 + 500 + 600);

const grok = report.providers.find((row) => row.id === 'grok');
assert.equal(grok.tokens.input, 200);
assert.ok(Math.abs(grok.cost - 0.0025) < 1e-9, "grok uses its own cost (ticks are 1e-10 USD)");
assert.ok(Math.abs(report.costByType.other - 0.0025) < 1e-9);

const antigravity = report.providers.find((row) => row.id === 'antigravity');
assert.equal(antigravity.tokens.input, 1000 + 400);
assert.equal(antigravity.tokens.cacheRead, 5000 + 600);
assert.equal(antigravity.tokens.output, 100 + 40);
assert.equal(antigravity.sessions, 2, 'antigravity parent + child subagent');
assert.ok(antigravity.cost > 0, 'antigravity gemini models are priced');

// Sources: sess-a + agyParent are threads; sidechain, agent-x1, linked codex, and agyChild are subagents.
const bySource = Object.fromEntries(report.sources.map((row) => [row.id, row]));
assert.equal(bySource.thread.tokens.output, 2 * 50 + 100, 'sess-a calls 1 and 2 + agyParent');
assert.equal(bySource.subagent.tokens.output, 50 + 50 + 20 + 40 + 40, 'sidechain call, subagent file, linked codex subagent, agy child');
assert.equal(bySource.bot.tokens.output, 50);
const durangoOnly = buildUsageReport(store.entries(), { range: '24h', links, now, source: 'durango' });
assert.equal(durangoOnly.sources.some((row) => row.id === 'other'), false);

// Pricing: Opus 5.5 list prices; 1h cache writes at 2× input; fast mode table; Antigravity Gemini & 3p models.
assert.equal(pricesForModel('claude', 'claude-opus-5-5')?.id, 'anthropic/claude-opus-5.5');
assert.equal(pricesForModel('claude', 'claude-haiku-4-5-20251001')?.id, 'anthropic/claude-haiku-4.5');
assert.equal(pricesForModel('codex', 'gpt-6.2-sol')?.id, 'openai/gpt-6.2-sol');
assert.equal(pricesForModel('antigravity', 'gemini-3.8-flash-low')?.id, 'google/gemini-3.8-flash');
assert.equal(pricesForModel('antigravity', 'gemini-4-neon-high')?.id, 'google/gemini-4-neon');
assert.equal(pricesForModel('antigravity', 'claude-opus-4-6-thinking')?.id, 'anthropic/claude-opus-4.6');
assert.equal(pricesForModel('claude', 'claude-imaginary-1'), null);
const opus = pricesForModel('claude', 'claude-opus-5-5').rates;
const priced = priceUsage('claude', 'claude-opus-5-5', { input: 1e6, cacheRead: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6, output: 1e6 });
assert.ok(Math.abs(priced.parts.input - opus.input) < 1e-9);
assert.ok(Math.abs(priced.parts.cacheRead - opus.input_cache_read) < 1e-9);
assert.ok(Math.abs(priced.parts.cacheWrite - (opus.input_cache_write + opus.input * 2)) < 1e-9);
assert.ok(Math.abs(priced.savings - (opus.input - opus.input_cache_read)) < 1e-9);
const fastPriced = priceUsage('claude', 'claude-opus-5-5', { input: 1e6, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 }, { fast: true });
assert.ok(Math.abs(fastPriced.parts.input - opus.fast.input) < 1e-9);
assert.ok(report.costBySpeed.fast > 0 && report.costBySpeed.fastPremium > 0, 'fast claude call and priority codex call');
const typeSum = Object.values(report.costByType).reduce((sum, value) => sum + value, 0);
assert.ok(Math.abs(typeSum - report.totals.cost) < 1e-9, 'cost by type adds up');
assert.ok(Math.abs(report.costBySpeed.standard + report.costBySpeed.fast - report.totals.cost) < 1e-9, 'cost by speed adds up');
const seriesSum = report.series.reduce((sum, bucket) => sum + Object.values(bucket.cost).reduce((a, b) => a + b, 0), 0);
assert.ok(Math.abs(seriesSum - report.totals.cost) < 1e-9, 'chart adds up');
assert.equal(report.series.length, 24);

// Ranges: the 40-day-old call shows only in 90 days.
assert.equal(buildUsageReport(store.entries(), { range: '30d', now }).providers.find((row) => row.id === 'claude').tokens.output, 300);
assert.equal(buildUsageReport(store.entries(), { range: '90d', now }).providers.find((row) => row.id === 'claude').tokens.output, 350);
assert.equal(buildUsageReport(store.entries(), { range: '7d', now }).series.length, 7);

// Limits from Codex logs.
assert.deepEqual(latestCodexLimits(store.entries()).value, limits);

// Incremental: appended lines are read from the saved offset, via the cache.
await fs.appendFile(path.join(roots.claude, '-repo', 'sess-a.jsonl'), jsonl([claudeCall('8', 0.5, base)]));
const reopened = createUsageStore({ roots, cacheFile });
await reopened.scan({ force: true });
const after = buildUsageReport(reopened.entries(), { range: '24h', links, now });
assert.equal(after.providers.find((row) => row.id === 'claude').tokens.output, 7 * 50);
assert.equal(reopened.entries().get(path.join(roots.claude, '-repo', 'sess-a.jsonl')).records.length, 4);

// Antigravity incremental cache (BB3): unchanged transcripts are never re-opened,
// while appended, modified-in-place, added (including nested subagents/ updates),
// and deleted transcripts update totals accurately.
const agyParentTranscript = path.join(roots.antigravity, agyParent, '.system_generated', 'logs', 'transcript.jsonl');
const agyChildTranscript = path.join(roots.antigravity, agyChild, '.system_generated', 'logs', 'transcript.jsonl');
const persistedCache = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
assert.equal(persistedCache.version, 2, 'cache uses schema version 2');
assert.ok(persistedCache.antigravity?.sessions?.[agyParent]?.hasSubagentsDir, 'persists Antigravity subagent directory index');

const openedPaths = [];
const originalFsOpen = fs.open;
fs.open = async function patchedOpen(targetPath, ...rest) {
  openedPaths.push(String(targetPath));
  return originalFsOpen.call(this, targetPath, ...rest);
};
try {
  // 1. Clean cache hit on reopen: zero fs.open calls on unchanged transcripts.
  const cachedStore = createUsageStore({ roots, cacheFile });
  await cachedStore.scan({ force: true });
  assert.equal(openedPaths.length, 0, 'unchanged transcripts are served from cache without opening files');
  assert.equal(cachedStore.stats().parsedFiles, 0);
  assert.ok(cachedStore.stats().cacheHits >= 2, 'reports cache hits for unchanged transcripts');
  assert.ok(cachedStore.stats().antigravitySubagentCacheHits >= 1, 'reuses cached Antigravity subagent dir listing');

  // 2. Append to Antigravity parent transcript: only parent transcript is opened and parsed.
  await fs.appendFile(
    agyParentTranscript,
    jsonl([
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: at(1), model: 'gemini-4-neon-high', input_tokens: 500, cache_read_tokens: 2000, output_tokens: 60 },
    ])
  );
  await cachedStore.scan({ force: true });
  assert.deepEqual(openedPaths, [agyParentTranscript], 'only the modified Antigravity transcript is opened');
  assert.equal(cachedStore.stats().parsedFiles, 1);
  let agyReport = buildUsageReport(cachedStore.entries(), { range: '24h', links, now }).providers.find((r) => r.id === 'antigravity');
  assert.equal(agyReport.tokens.input, 1000 + 500 + 400);
  assert.equal(agyReport.tokens.output, 100 + 60 + 40);

  // 3. In-place modification with identical byte size and newer mtimeMs: re-parsed accurately.
  openedPaths.length = 0;
  const modifiedLine = jsonl([
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: at(1.5), model: 'gemini-3.8-flash-low', input_tokens: 777, cache_read_tokens: 600, output_tokens: 55 },
  ]);
  const prevChildSize = (await fs.stat(agyChildTranscript)).size;
  assert.equal(Buffer.byteLength(modifiedLine), prevChildSize, 'fixture keeps exact same byte length');
  await fs.writeFile(agyChildTranscript, modifiedLine);
  const futureTime = new Date(Date.now() + 5000);
  await fs.utimes(agyChildTranscript, futureTime, futureTime);
  await cachedStore.scan({ force: true });
  assert.deepEqual(openedPaths, [agyChildTranscript], 'same-size mtime change triggers re-parse');
  agyReport = buildUsageReport(cachedStore.entries(), { range: '24h', links, now }).providers.find((r) => r.id === 'antigravity');
  assert.equal(agyReport.tokens.input, 1000 + 500 + 777);
  assert.equal(agyReport.tokens.output, 100 + 60 + 55);

  // 4. Add a new subagent inside existing parent's subagents/ subdir (without touching parent dir mtime).
  openedPaths.length = 0;
  const agyChild2 = 'agy-child-2';
  const agyChild2Transcript = path.join(roots.antigravity, agyChild2, '.system_generated', 'logs', 'transcript.jsonl');
  await fs.mkdir(path.dirname(agyChild2Transcript), { recursive: true });
  await fs.writeFile(
    agyChild2Transcript,
    jsonl([
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: at(0.5), model: 'gemini-3.8-flash-low', input_tokens: 250, cache_read_tokens: 100, output_tokens: 25 },
    ])
  );
  const subagentsDir = path.join(roots.antigravity, agyParent, '.system_generated', 'subagents');
  await fs.writeFile(path.join(subagentsDir, `${agyChild2}.json`), JSON.stringify({ state: 'SUBAGENT_STATE_DONE' }));
  // Bump subagents/ dir mtime explicitly to be immune to coarse filesystem timestamp resolution.
  const subFuture = new Date(Date.now() + 10_000);
  await fs.utimes(subagentsDir, subFuture, subFuture);

  await cachedStore.scan({ force: true });
  assert.deepEqual(openedPaths, [agyChild2Transcript], 'only the newly added subagent transcript is opened');
  const withChild2Report = buildUsageReport(cachedStore.entries(), { range: '24h', links, now });
  const agyWithChild2 = withChild2Report.providers.find((r) => r.id === 'antigravity');
  assert.equal(agyWithChild2.sessions, 3);
  assert.equal(agyWithChild2.tokens.output, 100 + 60 + 55 + 25);
  assert.equal(cachedStore.entries().get(agyChild2Transcript).parentSessionId, agyParent, 'detects subagent added inside nested subagents/ dir');

  // 5. Delete an Antigravity session: pruned from cache & totals drop accurately.
  openedPaths.length = 0;
  await fs.rm(path.join(roots.antigravity, agyChild2), { recursive: true, force: true });
  await cachedStore.scan({ force: true });
  assert.equal(openedPaths.length, 0, 'pruning deleted session does not re-read remaining transcripts');
  assert.equal(cachedStore.stats().prunedFiles, 1);
  assert.equal(cachedStore.entries().has(agyChild2Transcript), false);
  const afterDelete = buildUsageReport(cachedStore.entries(), { range: '24h', links, now }).providers.find((r) => r.id === 'antigravity');
  assert.equal(afterDelete.sessions, 2);
  assert.equal(afterDelete.tokens.output, 100 + 60 + 55);
  const prunedCacheDisk = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
  assert.equal(prunedCacheDisk.antigravity.sessions[agyChild2], undefined, 'deleted session pruned from persisted index');

  // 5b. Same-size rewrite with a trailing partial line (offset < size): re-parsed cleanly.
  const agyPartialId = 'agy-partial-1';
  const agyPartialTranscript = path.join(roots.antigravity, agyPartialId, '.system_generated', 'logs', 'transcript.jsonl');
  await fs.mkdir(path.dirname(agyPartialTranscript), { recursive: true });
  const partialBase =
    jsonl([{ step_index: 1, type: 'PLANNER_RESPONSE', created_at: at(1.5), model: 'gemini-3.8-flash-low', input_tokens: 111, cache_read_tokens: 100, output_tokens: 11 }]) +
    '{"partial":';
  await fs.writeFile(agyPartialTranscript, partialBase);
  await cachedStore.scan({ force: true });
  const partialEntry = cachedStore.entries().get(agyPartialTranscript);
  assert.ok(partialEntry.offset < partialEntry.size, 'trailing partial line leaves offset < size');
  assert.equal(partialEntry.records[0][2], 111);

  openedPaths.length = 0;
  const sameSizeRewrite =
    jsonl([{ step_index: 1, type: 'PLANNER_RESPONSE', created_at: at(1.5), model: 'gemini-3.8-flash-low', input_tokens: 222, cache_read_tokens: 100, output_tokens: 22 }]) +
    '{"partial":';
  assert.equal(Buffer.byteLength(sameSizeRewrite), Buffer.byteLength(partialBase));
  await fs.writeFile(agyPartialTranscript, sameSizeRewrite);
  const rewriteTime = new Date(Date.now() + 20_000);
  await fs.utimes(agyPartialTranscript, rewriteTime, rewriteTime);
  await cachedStore.scan({ force: true });
  assert.deepEqual(openedPaths, [agyPartialTranscript], 'same-size rewrite with trailing partial line re-parses from 0');
  assert.equal(cachedStore.entries().get(agyPartialTranscript).records[0][2], 222);

  // Clean up temporary partial-line session so subsequent totals stay clean.
  await fs.rm(path.join(roots.antigravity, agyPartialId), { recursive: true, force: true });
  await cachedStore.scan({ force: true });

  // 5c. Reconcile Antigravity parentSessionId removal on cache hit without re-reading transcript.
  openedPaths.length = 0;
  await fs.rm(path.join(subagentsDir, `${agyChild}.json`), { force: true });
  const subRemoveTime = new Date(Date.now() + 30_000);
  await fs.utimes(subagentsDir, subRemoveTime, subRemoveTime);
  await cachedStore.scan({ force: true });
  assert.equal(openedPaths.length, 0, 'reconciling removed subagent link does not re-read transcript');
  assert.equal(cachedStore.entries().get(agyChildTranscript).parentSessionId, null, 'clears removed parentSessionId on cache hit');
  // Re-add subagent link so later assertions see original attribution.
  await fs.writeFile(path.join(subagentsDir, `${agyChild}.json`), JSON.stringify({ state: 'SUBAGENT_STATE_DONE' }));
  const subRestoreTime = new Date(Date.now() + 35_000);
  await fs.utimes(subagentsDir, subRestoreTime, subRestoreTime);
  await cachedStore.scan({ force: true });
  assert.equal(cachedStore.entries().get(agyChildTranscript).parentSessionId, agyParent);
} finally {
  fs.open = originalFsOpen;
}

// 6. Concurrent first scans deduplicate cache load cleanly.
const concurrentStore = createUsageStore({ roots, cacheFile });
await Promise.all([concurrentStore.scan({ force: true }), concurrentStore.scan({ force: true })]);
assert.equal(
  buildUsageReport(concurrentStore.entries(), { range: '24h', links, now }).providers.find((r) => r.id === 'antigravity').tokens.output,
  100 + 60 + 55,
  'concurrent initial scans share a single cache load'
);

// 7. Malformed record tuples & out-of-bounds offsets in cache are discarded safely.
const malformedCacheFile = path.join(root, 'malformed-records-cache.json');
await fs.writeFile(
  malformedCacheFile,
  JSON.stringify({
    version: 2,
    files: {
      [agyParentTranscript]: {
        provider: 'antigravity',
        sessionId: agyParent,
        size: 10,
        mtimeMs: 1,
        offset: 9999, // invalid: offset > size
        records: ['not-a-tuple'],
      },
    },
  })
);
const malformedStore = createUsageStore({ roots, cacheFile: malformedCacheFile });
await malformedStore.scan({ force: true });
assert.equal(
  buildUsageReport(malformedStore.entries(), { range: '24h', links, now }).providers.find((r) => r.id === 'antigravity').tokens.output,
  100 + 60 + 55,
  'malformed cached entries are discarded and rescanned without throwing'
);

// 8. Corrupt cache file & unwritable cache path fall back gracefully without throwing.
const corruptCacheFile = path.join(root, 'corrupt-cache.json');
await fs.writeFile(corruptCacheFile, '{not valid json');
const corruptStore = createUsageStore({ roots, cacheFile: corruptCacheFile });
await corruptStore.scan({ force: true });
assert.equal(
  buildUsageReport(corruptStore.entries(), { range: '24h', links, now }).providers.find((r) => r.id === 'antigravity').tokens.output,
  100 + 60 + 55,
  'corrupt cache falls back to full scan'
);

const blockerFile = path.join(root, 'not-a-dir');
await fs.writeFile(blockerFile, 'x');
const unwritableStore = createUsageStore({ roots, cacheFile: path.join(blockerFile, 'nested', 'cache.json') });
await unwritableStore.scan({ force: true });
assert.equal(
  buildUsageReport(unwritableStore.entries(), { range: '24h', links, now }).providers.find((r) => r.id === 'antigravity').tokens.output,
  100 + 60 + 55,
  'unwritable cache path falls back to in-memory store'
);

// Claude limits from SDK rate_limit_event messages.
configureUsageLimits(() => root);
recordClaudeRateLimit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.82, resetsAt: 1795649182 } }, now);
recordClaudeRateLimit({ type: 'assistant' }, now);
assert.deepEqual(claudeRateLimits().seven_day, { status: 'allowed_warning', utilization: 0.82, resetsAt: 1795649182000, usingOverage: false, overageStatus: null, at: now });
// The shape Claude Code 2.1.329 sends: every window in unifiedWindows.
recordClaudeRateLimit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1795744800, rateLimitType: 'seven_day', overageStatus: 'rejected', isUsingOverage: false, unifiedWindows: { seven_day: { utilization: 0.01, resetsAt: 1795744800 }, five_hour: { utilization: 0.4, resetsAt: 1795000000 } } } }, now + 1);
assert.deepEqual(claudeRateLimits().seven_day, { status: 'allowed', utilization: 0.01, resetsAt: 1795744800000, usingOverage: false, overageStatus: 'rejected', at: now + 1 });
assert.equal(claudeRateLimits().five_hour.utilization, 0.4);
assert.equal(claudeRateLimits().five_hour.status, null);

// Live OAuth usage parsing: Claude & Codex wham.
const claudeLive = claudeWindowsFromOAuthUsage({
  five_hour: { utilization: 18, resets_at: '2026-11-22T15:00:00Z' },
  seven_day: { utilization: 5, resets_at: '2026-11-27T02:00:00Z' },
  limits: [
    { kind: 'weekly_all', group: 'weekly', percent: 5, resets_at: '2026-11-27T02:00:00Z' },
    { kind: 'weekly_scoped', group: 'weekly', percent: 12, resets_at: '2026-11-27T02:00:00Z', scope: { model: { display_name: 'Fable' } } },
  ],
  extra_usage: { is_enabled: true, utilization: 25 },
});
assert.deepEqual(
  claudeLive.map((w) => [w.id, w.label, w.usedPercent]),
  [
    ['five_hour', '5-hour session', 18],
    ['seven_day', 'Weekly · all models', 5],
    ['weekly_fable', 'Weekly · Fable', 12],
    ['extra_usage', 'Extra usage', 25],
  ]
);

const codexWham = codexLimitsFromWhamUsage({
  plan_type: 'prolite',
  rate_limit: {
    primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: 1795360000 },
    secondary_window: { used_percent: 3, limit_window_seconds: 604800, reset_at: 1795649183 },
  },
  code_review_rate_limit: {
    primary_window: { used_percent: 40, limit_window_seconds: 604800, reset_at: 1795649183 },
  },
  credits: { has_credits: true, unlimited: false, balance: '75000.00' },
});
assert.equal(codexWham.value.plan_type, 'prolite');
assert.deepEqual(codexWham.value.primary, { used_percent: 12, window_minutes: 300, resets_at: 1795360000 });
assert.deepEqual(codexWham.value.secondary, { used_percent: 3, window_minutes: 10080, resets_at: 1795649183 });
assert.equal(codexWham.value.additional[0].label, 'Code review');
assert.equal(codexWham.value.credits.balance, '75000.00');

// Grok CLI usage parsing (`grok usage --json`) and fallback behavior.
const grokCliOk = grokLimitsFromCliUsage({
  status: 'ok',
  plan: 'Ultra',
  period: 'weekly',
  usedPercent: 0.91,
  resetsAt: '2026-12-06T06:57:08Z',
  payAsYouGo: { mode: 'unlimited', usedCents: 0 },
  partialFailure: null,
});
assert.equal(grokCliOk.status, 'ok');
assert.equal(grokCliOk.plan, 'Ultra');
assert.equal(grokCliOk.extra, 'Pay-as-you-go: unlimited');
assert.deepEqual(grokCliOk.windows, [
  {
    id: 'subscription',
    label: 'Weekly',
    usedPercent: 0.91,
    resetsAt: Date.parse('2026-12-06T06:57:08Z'),
    windowMinutes: 10080,
  },
]);
assert.equal(
  grokLimitsFromCliUsage({
    status: 'ok',
    plan: 'Super',
    period: 'monthly',
    usedPercent: 42,
    payAsYouGo: { mode: 'limited', usedCents: 1250, limitCents: 5000 },
  }).extra,
  'Pay-as-you-go: $12.50 of $50.00'
);
assert.equal(grokLimitsFromCliUsage({ status: 'managedByTeam' }).status, 'unavailable');
assert.equal(grokLimitsFromCliUsage({ status: 'modelEndpoint' }).status, 'unavailable');
assert.equal(grokLimitsFromCliUsage({ status: 'apiKey' }).status, 'unavailable');
assert.equal(grokLimitsFromCliUsage({ status: 'noBillingData' }).status, 'unavailable');

// 1. Unified Cursor login alongside a stale expired x.ai entry uses `grok usage --json`.
const grokHomeCursor = path.join(root, 'grok-home-cursor');
await fs.mkdir(grokHomeCursor, { recursive: true });
await fs.writeFile(
  path.join(grokHomeCursor, 'auth.json'),
  JSON.stringify({
    'cursor::session': { key: 'cursor-jwt', auth_mode: 'oidc', oidc_issuer: 'https://cursor.com' },
    'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828': {
      key: 'expired-xai-jwt',
      auth_mode: 'oidc',
      expires_at: '2026-11-30T19:23:32Z',
    },
  })
);
let billingFetched = false;
const cursorLimits = await readGrokLimits({
  env: {},
  home: grokHomeCursor,
  resolveGrokBin: async () => '/usr/local/bin/grok',
  runCli: async (_bin, args) => {
    assert.deepEqual(args, ['usage', '--json']);
    return {
      ok: true,
      stdout: JSON.stringify({
        status: 'ok',
        plan: 'Ultra',
        period: 'weekly',
        usedPercent: 12.5,
        resetsAt: '2026-12-06T06:57:08Z',
        payAsYouGo: { mode: 'unlimited', usedCents: 0 },
      }),
      stderr: '',
    };
  },
  fetchBilling: async () => {
    billingFetched = true;
    return { status: 401, ok: false, body: null };
  },
});
assert.equal(billingFetched, false, 'cursor session must not hit legacy x.ai billing proxy');
assert.equal(cursorLimits.status, 'ok');
assert.equal(cursorLimits.plan, 'Ultra');
assert.equal(cursorLimits.windows[0].usedPercent, 12.5);

// 2. Shell-route fallback refreshes an expired x.ai token via `grok whoami` before retrying billing.
const grokHomeLegacy = path.join(root, 'grok-home-legacy');
await fs.mkdir(grokHomeLegacy, { recursive: true });
const legacyKey = 'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828';
await fs.writeFile(
  path.join(grokHomeLegacy, 'auth.json'),
  JSON.stringify({ [legacyKey]: { key: 'stale-token', refresh_token: 'rt-1', auth_mode: 'oidc' } })
);
const cliCalls = [];
const billingAuthHeaders = [];
const refreshedLimits = await readGrokLimits({
  env: {},
  home: grokHomeLegacy,
  resolveGrokBin: async () => '/usr/local/bin/grok',
  runCli: async (_bin, args) => {
    cliCalls.push(args);
    if (args[0] === 'usage') {
      return {
        ok: false,
        stdout: '',
        stderr: "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead.",
      };
    }
    if (args[0] === 'whoami') {
      await fs.writeFile(
        path.join(grokHomeLegacy, 'auth.json'),
        JSON.stringify({ [legacyKey]: { key: 'fresh-token', refresh_token: 'rt-2', auth_mode: 'oidc' } })
      );
      return { ok: true, stdout: '✓ Logged in', stderr: '' };
    }
    return { ok: false, stdout: '', stderr: '' };
  },
  fetchBilling: async (_url, init) => {
    billingAuthHeaders.push(init.headers.Authorization);
    if (init.headers.Authorization === 'Bearer stale-token') {
      return { status: 401, ok: false, body: { error: 'expired' } };
    }
    return {
      status: 200,
      ok: true,
      body: {
        config: {
          creditUsagePercent: 25,
          currentPeriod: {
            type: 'USAGE_PERIOD_TYPE_WEEKLY',
            start: '2026-11-30T00:00:00Z',
            end: '2026-12-07T00:00:00Z',
          },
        },
      },
    };
  },
});
assert.deepEqual(cliCalls, [['usage', '--json'], ['whoami']]);
assert.deepEqual(billingAuthHeaders, ['Bearer stale-token', 'Bearer fresh-token']);
assert.equal(refreshedLimits.status, 'ok');
assert.equal(refreshedLimits.windows[0].usedPercent, 25);

// 3. Expired Cursor session points users to Settings → Providers instead of running a turn.
const expiredCursor = await readGrokLimits({
  env: {},
  home: grokHomeCursor,
  resolveGrokBin: async () => '/usr/local/bin/grok',
  runCli: async () => ({
    ok: false,
    stdout: '',
    stderr: 'Error: Not signed in. Run `grok login` to authenticate.',
  }),
  fetchBilling: async () => {
    throw new Error('should not call legacy billing for cursor session');
  },
});
assert.equal(expiredCursor.status, 'expired');
assert.match(expiredCursor.detail, /Settings → Providers/);

// 4. Signed-out and API-key-only states return immediately without spawning `grok`.
let spawnedWhenSignedOut = false;
const signedOut = await readGrokLimits({
  env: {},
  home: path.join(root, 'grok-home-missing'),
  resolveGrokBin: async () => {
    spawnedWhenSignedOut = true;
    return '/usr/local/bin/grok';
  },
});
assert.equal(signedOut.status, 'signed-out');
assert.equal(spawnedWhenSignedOut, false);

const apiKeyOnly = await readGrokLimits({
  env: { XAI_API_KEY: 'xai-test' },
  home: path.join(root, 'grok-home-missing'),
  resolveGrokBin: async () => {
    throw new Error('should not spawn grok when only XAI_API_KEY is set');
  },
});
assert.equal(apiKeyOnly.status, 'unavailable');

// 5. Grok 2.0 agent-host usage.json discovery, meta.json cwd, and multi-vendor pricing.
{
  const grokHome = path.join(root, 'grok2-home');
  const ahSess = path.join(grokHome, 'agent-host', 'sessions', 'grok-ah-1');
  await fs.mkdir(ahSess, { recursive: true });
  await fs.writeFile(
    path.join(ahSess, 'meta.json'),
    JSON.stringify({ sessionId: 'grok-ah-1', workspacePaths: ['/repo-unified'] })
  );
  await fs.writeFile(
    path.join(ahSess, 'usage.json'),
    JSON.stringify({
      sessionId: 'grok-ah-1',
      turns: [
        {
          turnNumber: 1,
          endedAt: at(1),
          modelUsage: {
            'claude-opus-5-5': { inputTokens: 1000, cachedReadTokens: 200, cacheCreationTokens: 0, outputTokens: 100 },
          },
        },
      ],
    })
  );
  const resolvedRoots = usageLogRoots({ GROK_HOME: grokHome }, root);
  assert.deepEqual(resolvedRoots.grok, [
    path.join(grokHome, 'agent-host', 'sessions'),
    path.join(grokHome, 'sessions'),
  ]);
  const grok2Store = createUsageStore({
    cacheFile: path.join(root, 'grok2-cache.json'),
    roots: {
      claude: path.join(root, 'empty-claude'),
      codex: [],
      antigravity: path.join(root, 'empty-agy'),
      grok: resolvedRoots.grok,
    },
  });
  await grok2Store.scan({ force: true });
  const grok2Report = buildUsageReport(grok2Store.entries(), { range: '24h', now });
  const grok2Provider = grok2Report.providers.find((row) => row.id === 'grok');
  assert.ok(grok2Provider, 'Grok 2.0 agent-host usage.json should be discovered');
  assert.equal(grok2Provider.tokens.input, 800);
  assert.equal(grok2Provider.tokens.cacheRead, 200);
  assert.equal(grok2Provider.tokens.output, 100);
  assert.ok(grok2Provider.cost > 0, 'unified Grok run using Claude should receive non-zero API estimate');
  assert.ok(
    [...grok2Store.entries().values()].some((entry) => entry.sessionId === 'grok-ah-1' && entry.meta?.cwd === '/repo-unified'),
    'Grok 2.0 agent-host meta.json workspacePaths should populate entry cwd'
  );
  assert.ok(
    pricesForModel('grok', 'claude-opus-5-5'),
    'unified Grok runs using Claude models should resolve Anthropic list pricing'
  );
  assert.ok(
    pricesForModel('grok', 'gpt-6.2-sol'),
    'unified Grok runs using GPT models should resolve OpenAI list pricing'
  );
}

await fs.rm(root, { recursive: true, force: true });
console.log('usage stats: ok');
