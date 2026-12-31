// Antigravity (agy) provider checks. Unit checks always run; set
// AGY_LIVE=1 to also drive real `agy acp` turns (needs a signed-in agy on
// PATH; uses the cheapest Gemini model). Run through
// scripts/run-electron-test.mjs, which exits 0 even on failure: read the
// PASS/FAIL lines.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { app } from 'electron';
import {
  ANTIGRAVITY_BACKGROUND_COMMAND_TIPS,
  antigravityExtraDirsFromArgs,
  antigravityRunDrivers,
  antigravityStatsFromPromptResult,
  antigravityToolLabel,
  buildAntigravitySystemPromptAppend,
  cancelAntigravityRun,
  createAntigravityAcpDriver,
  isAntigravityVersionAtLeast,
  steerAntigravityRun,
} from '../src/main/antigravity-driver.js';
import {
  antigravityCommandOutlivesPrompt,
  antigravityEditDiff,
  antigravityToolOutlivesPrompt,
  closeAntigravitySession,
  extractAntigravityAutoReview,
  extractAntigravityContentDiff,
  formatAntigravityAutoReviewReason,
} from '../src/main/antigravity-protocol.js';
import { createAntigravitySessionManager } from '../src/main/antigravity-session-manager.js';
import { EventEmitter } from 'node:events';
import {
  antigravityWireModelId,
  groupAntigravityModelRows,
  parseAntigravityModelsOutput,
} from '../src/main/models.js';
import {
  buildAntigravityModelsFromAcpProbe,
  clearCachedAntigravityAcpInfo,
  getCachedAntigravityAcpInfo,
  probeAntigravityModelsOverAcp,
} from '../src/main/antigravity-models-probe.js';
import {
  antigravityCliHome,
  sweepOrphanAntigravityTempSessions,
} from '../src/main/antigravity-session-files.js';
import { parseAntigravityLoginUrl, parseAntigravityModelRows } from '../src/main/provider-updates.js';
import {
  ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES,
  ANTIGRAVITY_MAX_AGENT_LENGTH,
  ANTIGRAVITY_MAX_DIR_LENGTH,
  antigravityEnvForOptions,
  commandForModel,
  normalizeAntigravityAdditionalDirectories,
  resolveAntigravityLayeredOptions,
  validateAntigravityProviderOptions,
} from '../src/main/command-for-model.js';
import { createProviderSignInWatch } from '../src/main/provider-sign-in-watch.js';
import { antigravityVersionError } from '../src/main/antigravity-driver.js';
import { antigravityFailureFromErrorText } from '../src/main/antigravity-turn-outcome.js';
import {
  ANTIGRAVITY_WORKFLOW_TOOLS,
  antigravityChildReports,
  createAntigravityChildReportCache,
  handleAntigravitySubagentLine,
} from '../src/main/antigravity-child-work.js';
import { codexLimitsFromRateLimitsRead, grokWindowsFromBilling } from '../src/main/provider-usage-limits.js';

let failures = 0;
// AGY_ONLY=<regex> runs only the matching checks.
const only = process.env.AGY_ONLY ? new RegExp(process.env.AGY_ONLY) : null;
const check = async (name, fn) => {
  if (only && !only.test(name)) return;
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}\n${error?.stack ?? error}`);
  }
};

await check('parses and groups `agy models` output by reasoning effort', () => {
  const models = parseAntigravityModelsOutput(
    [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
      'gemini-4-neon-low\tGemini 4 Neon (Low)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
      'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
      'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
      'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
      'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
      'claude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)',
      'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
    ].join('\n')
  );
  assert.deepEqual(
    models.map((model) => [
      model.id,
      model.label,
      model.reasoningEfforts ?? null,
      model.defaultReasoningEffort ?? null,
      model.command,
      model.providerId,
    ]),
    [
      ['antigravity:gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high', 'agy', 'antigravity'],
      ['antigravity:gemini-pro-orchestrator-neon', 'Orchestrator (Neon)', null, null, 'agy', 'antigravity'],
      ['antigravity:gemini-3.8-flash', 'Gemini 3.8 Flash', ['low', 'medium', 'high'], 'high', 'agy', 'antigravity'],
      ['antigravity:claude-opus-5-5', 'Claude Opus 5.5', ['low', 'medium', 'high'], 'high', 'agy', 'antigravity'],
      ['antigravity:claude-opus-4-6-thinking', 'Claude Opus 4.6 (Thinking)', null, null, 'agy', 'antigravity'],
      ['antigravity:gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)', null, null, 'agy', 'antigravity'],
    ]
  );
  assert.equal(antigravityWireModelId(models[0], 'xhigh'), 'gemini-4-neon-xhigh');
  assert.equal(antigravityWireModelId(models[0], undefined), 'gemini-4-neon-high');
  assert.equal(antigravityWireModelId(models[2], 'xhigh'), 'gemini-3.8-flash-high');
  assert.equal(antigravityWireModelId(models[1], 'xhigh'), 'gemini-pro-orchestrator-neon');
  assert.equal(antigravityWireModelId(models[5], 'high'), 'gpt-oss-120b-medium');
  assert.equal(parseAntigravityModelsOutput('Error: authentication required').length, 0);
  assert.equal(parseAntigravityModelRows('Fetching available models...\na\tA\n').length, 1);
});

await check('per-turn usage from the prompt result', () => {
  assert.deepEqual(
    antigravityStatsFromPromptResult({
      stopReason: 'end_turn',
      usage: { inputTokens: 11095, outputTokens: 38, cachedReadTokens: 6911, thoughtTokens: 0, totalTokens: 18044 },
    }),
    { inputTokens: 11095, outputTokens: 38, cachedReadTokens: 6911, reasoningTokens: 0, totalTokens: 18044 }
  );
  assert.deepEqual(
    antigravityStatsFromPromptResult({
      stopReason: 'end_turn',
      usage: { inputTokens: 500, outputTokens: 50, cachedReadTokens: 100, thoughtTokens: 10, totalTokens: 660 },
      contextTokens: 25000,
      contextWindow: 1000000,
    }),
    {
      inputTokens: 500,
      outputTokens: 50,
      cachedReadTokens: 100,
      reasoningTokens: 10,
      totalTokens: 660,
      contextTokens: 25000,
      contextWindow: 1000000,
    }
  );
  assert.deepEqual(
    antigravityStatsFromPromptResult({ contextTokens: 12000, contextWindow: 200000 }),
    { contextTokens: 12000, contextWindow: 200000 }
  );
  assert.equal(antigravityStatsFromPromptResult({}), null);
});

await check('finds the Google sign-in link', () => {
  const url =
    'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=x&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc';
  assert.equal(parseAntigravityLoginUrl(`Open this link in a browser to log in with Google:\n\n  ${url}\n\nThen paste`), url);
  assert.equal(parseAntigravityLoginUrl(`partial ${url}`), null);
});

await check('command and labels', () => {
  assert.deepEqual(
    commandForModel(
      { providerId: 'antigravity', slug: 'gemini-4-neon' },
      { prompt: 'x', projectPath: '/tmp', accessMode: 'workspace-write', providerOptions: { extraArgs: '--add-dir /a' } }
    ),
    ['agy', 'acp', '--process-per-session', '--add-dir', '/a']
  );
  assert.deepEqual(
    commandForModel({ providerId: 'antigravity', slug: 'x' }, { prompt: 'x', projectPath: '/tmp', accessMode: 'full-access' }),
    ['agy', 'acp', '--process-per-session', '--dangerously-skip-permissions']
  );
  assert.deepEqual(
    commandForModel(
      { providerId: 'antigravity', slug: 'x' },
      { prompt: 'x', projectPath: '/tmp', accessMode: 'workspace-write', providerOptions: { extraArgs: '--process-per-session' } }
    ),
    ['agy', 'acp', '--process-per-session']
  );
  assert.deepEqual(
    commandForModel(
      { providerId: 'antigravity', slug: 'gemini-4-neon' },
      {
        prompt: 'x',
        projectPath: '/tmp',
        accessMode: 'workspace-write',
        providerOptions: {
          antigravitySandbox: true,
          antigravityAgent: '  reviewer  ',
          antigravityAdditionalDirectories: ['/dir/one', '/dir/two', '/dir/one', '   '],
          extraArgs: '--disable-telemetry',
        },
      }
    ),
    [
      'agy',
      'acp',
      '--process-per-session',
      '--sandbox',
      '--agent',
      'reviewer',
      '--add-dir',
      '/dir/one',
      '--add-dir',
      '/dir/two',
      '--disable-telemetry',
    ]
  );
  assert.deepEqual(
    normalizeAntigravityAdditionalDirectories('/a//x/\n\n /b/ \n/a/x'),
    ['/a/x', '/b']
  );
  assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: 0.75 }), {
    AGY_CLI_AUTO_COMPACT_OVERRIDE: '0.75',
  });
  assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: '120000' }), {
    AGY_CLI_AUTO_COMPACT_OVERRIDE: '120000',
  });
  assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: null }), {});
  assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: 0 }), {});
  assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: -5 }), {});
  assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: [100] }), {});
  assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: { value: 100 } }), {});
  assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: true }), {});
  assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: 1e12 }), {});

  // Strict validation rejects option-shaped values, control chars, and non-primitive thresholds.
  assert.equal(validateAntigravityProviderOptions({ antigravityAgent: '--sandbox' }).ok, false);
  assert.equal(validateAntigravityProviderOptions({ antigravityAgent: 'bad\0agent' }).ok, false);
  assert.equal(validateAntigravityProviderOptions({ antigravityAgent: 'bad\nagent' }).ok, false);
  assert.equal(validateAntigravityProviderOptions({ antigravityAdditionalDirectories: ['--add-dir'] }).ok, false);
  assert.equal(validateAntigravityProviderOptions({ antigravityAdditionalDirectories: ['/tmp/\0evil'] }).ok, false);
  assert.equal(validateAntigravityProviderOptions({ antigravityAutoCompactOverride: [100] }).ok, false);
  assert.equal(validateAntigravityProviderOptions({ antigravityAutoCompactOverride: {} }).ok, false);
  assert.equal(validateAntigravityProviderOptions({ antigravityAutoCompactOverride: 0 }).ok, false);
  assert.equal(validateAntigravityProviderOptions({ antigravityAutoCompactOverride: 99_999_999 }).ok, false);
  const validOpts = validateAntigravityProviderOptions({
    antigravitySandbox: true,
    antigravityAgent: ' reviewer ',
    antigravityAdditionalDirectories: ['/dir//one/', '/dir/one'],
    antigravityAutoCompactOverride: '0.8',
  });
  assert.equal(validOpts.ok, true);
  assert.deepEqual(validOpts.normalized, {
    antigravitySandbox: true,
    antigravityAgent: 'reviewer',
    antigravityAdditionalDirectories: ['/dir/one'],
    antigravityAutoCompactOverride: 0.8,
  });
  // Defense in depth: commandForModel ignores option-shaped agent/dir even if called directly.
  assert.deepEqual(
    commandForModel(
      { providerId: 'antigravity', slug: 'gemini-4-neon' },
      {
        prompt: 'x',
        projectPath: '/tmp',
        accessMode: 'workspace-write',
        providerOptions: {
          antigravityAgent: '--dangerously-skip-permissions',
          antigravityAdditionalDirectories: ['--sandbox'],
        },
      }
    ),
    ['agy', 'acp', '--process-per-session']
  );
  assert.equal(antigravityToolLabel('run_command'), 'Command');
  assert.equal(antigravityToolLabel('mcp_orion_read_thread'), 'orion · read thread');
  assert.equal(antigravityToolLabel('update_steps'), 'Steps');
  assert.equal(antigravityToolLabel('run_workflow'), 'Workflow');
  assert.equal(antigravityToolLabel('manage_task'), 'Task');
  assert.equal(antigravityToolLabel('manage_subagents'), 'Subagents');
  assert.equal(antigravityToolLabel('define_subagent'), 'Define subagent');
  assert.equal(antigravityToolLabel('swarm'), 'Swarm');
  assert.equal(antigravityToolLabel('read_file'), 'Read');
  assert.equal(antigravityToolLabel('list_resources'), 'List resources');
  assert.equal(antigravityToolLabel('read_resource'), 'Read resource');
  assert.equal(antigravityToolLabel('call_mcp_tool'), 'MCP tool');
});

await check('version gate', () => {
  assert.match(antigravityVersionError('1.4.9'), /needs 1\.5 or newer/);
  assert.equal(antigravityVersionError('1.5.0'), null);
  assert.equal(antigravityVersionError('1.5.14'), null);
  assert.equal(antigravityVersionError('2.0.0'), null);
  assert.equal(antigravityVersionError(undefined), null);
  assert.equal(isAntigravityVersionAtLeast('1.5.16', '1.5.16'), true);
  assert.equal(isAntigravityVersionAtLeast('1.5.19', '1.5.15'), true);
  assert.equal(isAntigravityVersionAtLeast('1.5.14', '1.5.15'), false);
  assert.equal(isAntigravityVersionAtLeast('1.5.15', '1.5.16'), false);
  assert.equal(isAntigravityVersionAtLeast(null, '1.5.15'), false);
});

await check('classifies error steps', () => {
  const quota = antigravityFailureFromErrorText('RESOURCE_EXHAUSTED (code 429): out of quota reason:QUOTA_EXHAUSTED quotaResetDelay:1h30m ]', { now: 0 });
  assert.match(quota.message, /quota for this period/);
  assert.match(quota.message, /\/usage/);
  assert.doesNotMatch(quota.message, /Settings → Usage/);
  assert.equal(antigravityFailureFromErrorText('', { stopReason: 'refusal' }).brokenSession, false);
  const prepaid = antigravityFailureFromErrorText(
    "RESOURCE_EXHAUSTED (code 429): Your organization's prepaid balance is insufficient. Contact your administrator to add funds."
  );
  assert.match(prepaid.message, /prepaid balance is insufficient/i);
  assert.equal(prepaid.retryable, false);
  assert.equal(prepaid.brokenSession, false);
  const prepaidReason = antigravityFailureFromErrorText(
    'RESOURCE_EXHAUSTED (code 429): empty wallet reason:INSUFFICIENT_PREPAID_BALANCE ]',
    { stopReason: 'refusal' }
  );
  assert.match(prepaidReason.message, /prepaid balance is insufficient/i);
  assert.equal(prepaidReason.retryable, false);
  assert.equal(prepaidReason.brokenSession, false);
  // 503 with an unrelated PREPAID_* service reason stays classified as transient 503.
  const prepaidService503 = antigravityFailureFromErrorText(
    'Error 503, Message: backend unavailable reason:PREPAID_SERVICE_UNAVAILABLE, Status: UNAVAILABLE'
  );
  assert.equal(prepaidService503.retryable, true);
  assert.doesNotMatch(prepaidService503.message, /prepaid balance is insufficient/i);
  const broken = antigravityFailureFromErrorText('messages.3.content.0.thinking.signature: Field required');
  assert.equal(broken.brokenSession, true);
  assert.match(antigravityFailureFromErrorText('NOT_FOUND (code 404): model not found\u0012').message, /can't use this model: model not found/);
  assert.match(antigravityFailureFromErrorText('Error 503, Message: backend down, Status: UNAVAILABLE').message, /backend down \(UNAVAILABLE, HTTP 503\)/);
  assert.equal(antigravityFailureFromErrorText(''), null);
});

await check('limits parsing', () => {
  assert.deepEqual(grokWindowsFromBilling({ config: { creditUsagePercent: 1, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-11-22T06:57:08Z', end: '2026-11-29T06:57:08Z' } } })[0].label, 'Weekly');
  const codex = codexLimitsFromRateLimitsRead({ rateLimits: { primary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: 5 }, planType: 'plus' } });
  assert.deepEqual(codex.value.primary, { used_percent: 1, window_minutes: 10080, resets_at: 5 });
});

await check('subagent transcript lines', () => {
  const events = [];
  const api = { prompt: (p) => events.push(['prompt', p]), text: (t) => events.push(['text', t]), activity: (a) => events.push(['activity', a.key ?? a.updateForKey, a.status, a.title ?? a.output]), stats: () => {}, metadata: () => {} };
  const ctx = {};
  handleAntigravitySubagentLine({ step_index: 0, type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=x content=Run ls\n</SYSTEM_MESSAGE>' }, api, ctx);
  handleAntigravitySubagentLine({ step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls -la"' } }] }, api, ctx);
  handleAntigravitySubagentLine({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'total 0' }, api, ctx);
  handleAntigravitySubagentLine({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'Done.' }, api, ctx);
  assert.deepEqual(events, [
    ['prompt', 'Run ls'],
    ['activity', 'step-1-0', 'running', 'Command - ls -la'],
    ['activity', 'step-1-0', 'done', 'total 0'],
    ['text', 'Done.'],
  ]);
});

await check('sign-in watch reports only providers whose files changed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-signin-'));
  const token = path.join(dir, 'antigravity-oauth-token');
  const other = path.join(dir, 'auth.json');
  fs.writeFileSync(token, 'a');
  fs.writeFileSync(other, 'b');
  const seen = [];
  const watch = createProviderSignInWatch({
    files: () => ({ antigravity: [token], grok: [other], codex: [path.join(dir, 'missing.json')] }),
    onChange: (ids) => seen.push(ids),
    minIntervalMs: 0,
  });
  assert.deepEqual(await watch.check(), [], 'the first check only records the baseline');
  assert.deepEqual(await watch.check(), []);
  fs.writeFileSync(token, 'refreshed oauth access token');
  assert.deepEqual(await watch.check(), [], 'in-place Antigravity OAuth refresh does not trigger a sign-in storm');
  fs.rmSync(token);
  assert.deepEqual(await watch.check(), ['antigravity'], 'Antigravity sign-out triggers');
  fs.writeFileSync(token, 'signed in again');
  assert.deepEqual(await watch.check(), ['antigravity'], 'Antigravity sign-in triggers');
  fs.rmSync(other);
  assert.deepEqual(await watch.check(), ['grok'], 'signing out counts too');
  assert.deepEqual(seen, [['antigravity'], ['antigravity'], ['grok']]);
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- deterministic driver checks against a scripted fake agent ---------------
// `respond(method, params)` returns a result (or a promise of one); requests
// the driver answers (permissions, elicitations) are collected in `answers`.
const fakeWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fake-ws-')));
const fakeAgent = ({
  respond,
  accessMode = 'full-access',
  promptText = 'hi',
  systemPromptAppend = '',
  attachments = [],
  resumeSessionId = null,
  forkSession = false,
  requireFork = false,
  extraWorkspaceDirs = [],
  mcpServers = [],
  httpMcpServers = [],
  sessionState = null,
  nextRequestId = null,
  handshakeTimeoutMs,
  promptInactivityTimeoutMs,
  postSettleCommandHoldMs,
  childWatchPollMs,
  staleCommandTimeoutMs,
  staleCommandIdleMs,
  maxStaleCommandNudges,
  steerAcceptWaitMs,
  steerRetryDelayMs,
  childReconcileWindowMs,
  childReconcilePollMs,
  maxTransientRetries,
  transientRetryDelayMs,
  onUserInput,
  model = { providerId: 'antigravity', slug: 'gemini-3.8-flash-low' },
  reasoningEffort,
}) => {
  const sent = [];
  const answers = [];
  const events = {
    text: '',
    turnEnds: [],
    fatal: null,
    fatalMeta: null,
    done: [],
    spawned: [],
    slashCommands: [],
    sessionTitles: [],
    resumeFallbacks: 0,
    sessionIds: [],
    activities: new Map(),
  };
  let driver;
  const child = {
    stdin: {
      write: (line) => {
        const message = JSON.parse(line);
        sent.push(message);
        if (message.method && message.id !== undefined) {
          Promise.resolve(respond(message.method, message.params)).then((result) => {
            if (result !== undefined) driver.handleMessage({ jsonrpc: '2.0', id: message.id, ...(result?.error ? { error: result.error } : { result }) });
          });
        } else if (!message.method) {
          answers.push(message);
        }
        return true;
      },
    },
  };
  driver = createAntigravityAcpDriver({
    child,
    cwd: fakeWorkspace,
    model,
    reasoningEffort,
    promptText,
    systemPromptAppend,
    attachments,
    resumeSessionId,
    forkSession,
    requireFork,
    accessMode,
    extraWorkspaceDirs,
    mcpServers,
    httpMcpServers,
    sessionState,
    nextRequestId,
    ...(handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs } : {}),
    ...(promptInactivityTimeoutMs !== undefined ? { promptInactivityTimeoutMs } : {}),
    ...(postSettleCommandHoldMs !== undefined ? { postSettleCommandHoldMs } : {}),
    ...(childWatchPollMs !== undefined ? { childWatchPollMs } : {}),
    ...(staleCommandTimeoutMs !== undefined ? { staleCommandTimeoutMs } : {}),
    ...(staleCommandIdleMs !== undefined ? { staleCommandIdleMs } : {}),
    ...(maxStaleCommandNudges !== undefined ? { maxStaleCommandNudges } : {}),
    ...(steerAcceptWaitMs !== undefined ? { steerAcceptWaitMs } : {}),
    ...(steerRetryDelayMs !== undefined ? { steerRetryDelayMs } : {}),
    ...(childReconcileWindowMs !== undefined ? { childReconcileWindowMs } : {}),
    ...(childReconcilePollMs !== undefined ? { childReconcilePollMs } : {}),
    ...(maxTransientRetries !== undefined ? { maxTransientRetries } : {}),
    ...(transientRetryDelayMs !== undefined ? { transientRetryDelayMs } : {}),
    threadId: 'thread-1',
    callbacks: {
      onSessionId: (id) => {
        events.sessionIds.push(id);
      },
      onReasoning: () => {},
      onText: (text) => {
        events.text += text;
      },
      onNotice: (notice) => { events.notice = notice; },
      onActivity: (activity) => events.activities.set(activity.key, activity),
      onTurnEnd: (result) => events.turnEnds.push(result),
      onFatal: (message, meta) => {
        events.fatal = message;
        events.fatalMeta = meta ?? null;
      },
      onSubagentSpawn: (meta) => events.spawned.push(meta),
      onSubagentDone: (id, info) => events.done.push([id, info]),
      onSlashCommands: (commands) => events.slashCommands.push(commands),
      onSessionTitle: (title) => events.sessionTitles.push(title),
      onResumeFallback: () => {
        events.resumeFallbacks += 1;
      },
      ...(onUserInput ? { onUserInput: () => onUserInput(driver) } : {}),
    },
  });
  const notify = (update) => driver.handleMessage({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update } });
  const ask = (id, method, params) => driver.handleMessage({ jsonrpc: '2.0', id, method, params });
  return { driver, sent, answers, events, notify, ask };
};
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
const baseRespond = (prompts) => (method) => {
  if (method === 'initialize') return { agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' }, agentCapabilities: {} };
  if (method === 'session/new') return { sessionId: 'sess-1' };
  if (method === 'session/set_model' || method === 'session/set_mode') return {};
  if (method === 'session/prompt') return prompts.shift()?.promise ?? { stopReason: 'end_turn' };
  return {};
};
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const permissionAnswer = async (agent, id, toolCall) => {
  agent.ask(id, 'session/request_permission', {
    toolCall,
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  });
  await tick();
  return agent.answers.find((answer) => answer.id === id)?.result?.outcome?.optionId;
};

await check('fake: permission policy by access mode', async () => {
  const prompt = deferred();
  const ws = fakeAgent({ respond: baseRespond([prompt]), accessMode: 'workspace-write' });
  void ws.driver.start();
  await tick(20);
  assert.equal(await permissionAnswer(ws, 'p1', { toolCallId: 'c1', name: 'write_file', kind: 'edit', locations: [{ path: path.join(fakeWorkspace, 'a.txt') }] }), 'allow');
  assert.equal(await permissionAnswer(ws, 'p2', { toolCallId: 'c2', name: 'write_file', kind: 'edit', locations: [{ path: '/etc/x' }] }), 'deny');
  assert.equal(await permissionAnswer(ws, 'p3', { toolCallId: 'c3', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'ls' } }), 'deny');
  assert.equal(await permissionAnswer(ws, 'p4', { toolCallId: 'c4', name: 'mcp_orion_read_thread', kind: 'other' }), 'allow');
  const ro = fakeAgent({ respond: baseRespond([deferred()]), accessMode: 'read-only' });
  void ro.driver.start();
  await tick(20);
  assert.equal(await permissionAnswer(ro, 'p5', { toolCallId: 'c5', name: 'write_file', kind: 'edit', locations: [{ path: path.join(fakeWorkspace, 'a.txt') }] }), 'deny');
  assert.equal(await permissionAnswer(ro, 'p6', { toolCallId: 'c6', name: 'view_file', kind: 'read' }), 'allow');
  const spoof = fakeAgent({ respond: baseRespond([deferred()]), accessMode: 'read-only', mcpServers: [{ name: 'orion_tools', command: 'x', args: [], env: [] }] });
  void spoof.driver.start();
  await tick(20);
  assert.equal(await permissionAnswer(spoof, 'p7', { toolCallId: 'c7', name: 'mcp_orion_tools_read_thread', kind: 'other' }), 'deny');
});

await check('fake: elicitation question maps labels and free text', async () => {
  const prompt = deferred();
  const agent = fakeAgent({
    respond: baseRespond([prompt]),
    onUserInput: (driver) => {
      for (const request of driver.getUserInputs()) driver.answerUserInput(request.requestId, { q1: ['Green', 'teal, actually'] });
    },
  });
  void agent.driver.start();
  await tick(20);
  agent.ask('e1', 'elicitation/create', {
    mode: 'form',
    message: 'The agent has a question.',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: { type: 'string', title: 'Which color?', oneOf: [{ const: '1', title: 'Red' }, { const: '2', title: 'Green' }] },
        q1_other: { type: 'string', title: 'Other' },
      },
    },
  });
  await tick();
  assert.deepEqual(agent.answers.find((answer) => answer.id === 'e1')?.result, {
    action: 'accept',
    content: { q1: '2', q1_other: 'teal, actually' },
  });
  const qaActivity = agent.events.activities.get('question:e1');
  assert.ok(qaActivity, 'elicitation answer should record a Question activity with Q&A output');
  assert.match(qaActivity.output ?? '', /Q: Which color\?/);
  assert.match(qaActivity.output ?? '', /A: Green, teal, actually/);

  // When an ask_question tool_call is running, elicitation answers attach to it and survive a subsequent empty completion update.
  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'ask-call-1',
    name: 'ask_question',
    title: 'Question',
    kind: 'other',
    status: 'in_progress',
    rawInput: { questions: [{ question: 'Pick a color?' }] },
  });
  agent.ask('e2', 'elicitation/create', {
    mode: 'form',
    message: 'Pick a color?',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: { type: 'string', title: 'Pick a color?', oneOf: [{ const: '1', title: 'Red' }, { const: '2', title: 'Green' }] },
        q1_other: { type: 'string', title: 'Other' },
      },
    },
  });
  await tick();
  agent.notify({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'ask-call-1',
    status: 'completed',
  });
  await tick();
  const attachedQa = agent.events.activities.get('ask-call-1');
  assert.ok(attachedQa, 'ask_question tool activity should exist');
  assert.deepEqual(attachedQa.questionAnswers, [{ question: 'Pick a color?', answer: 'Green, teal, actually' }]);
  assert.equal(attachedQa.status, 'done');
  assert.match(attachedQa.output ?? '', /Q: Pick a color\?/);
  assert.match(attachedQa.output ?? '', /A: Green, teal, actually/);
});

await check('fake: a steer supersedes the running prompt; only the newest ends the turn', async () => {
  const first = deferred();
  const second = deferred();
  const agent = fakeAgent({ respond: baseRespond([first, second]) });
  void agent.driver.start();
  await tick(20);
  const steering = agent.driver.steer('also BANANA');
  await tick(20);
  first.resolve({ stopReason: 'end_turn' });
  assert.equal(await steering, true);
  await tick(20);
  assert.equal(agent.events.turnEnds.length, 0, 'the superseded prompt does not end the turn');
  agent.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'BANANA' } });
  second.resolve({ stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } });
  await tick(50);
  assert.equal(agent.events.turnEnds.length, 1);
  assert.equal(agent.events.turnEnds[0].usage.inputTokens, 5);
  assert.equal(agent.sent.filter((message) => message.method === 'session/prompt').length, 2);
});

await check('fake: sameTurnOnly steer succeeds on accept and returns false cleanly on immediate error', async () => {
  // 1. Accepted sameTurnOnly steer via steerAntigravityRun supersedes the prompt.
  const first = deferred();
  const second = deferred();
  const okAgent = fakeAgent({ respond: baseRespond([first, second]), steerAcceptWaitMs: 30 });
  antigravityRunDrivers.set('run-chat-steer-ok', okAgent.driver);
  try {
    void okAgent.driver.start();
    await tick(20);
    const steering = steerAntigravityRun('run-chat-steer-ok', 'consult another model', [], { sameTurnOnly: true });
    await tick(20);
    first.resolve({ stopReason: 'end_turn' });
    assert.equal(await steering, true);
    second.resolve({ stopReason: 'end_turn' });
    await tick(40);
    assert.equal(okAgent.events.turnEnds.length, 1);
  } finally {
    antigravityRunDrivers.delete('run-chat-steer-ok');
  }

  // 2. Immediate non-BUSY JSON-RPC error during sameTurnOnly steer returns false without killing the active turn.
  const activePrompt = deferred();
  const baseErrRespond = baseRespond([activePrompt]);
  let promptCalls = 0;
  const errAgent = fakeAgent({
    steerAcceptWaitMs: 40,
    respond: async (method, params) => {
      if (method === 'session/prompt') {
        promptCalls += 1;
        if (promptCalls === 1) return activePrompt.promise;
        return { error: { code: -32000, message: 'Steer rejected by session' } };
      }
      return baseErrRespond(method, params);
    },
  });
  antigravityRunDrivers.set('run-chat-steer-err', errAgent.driver);
  try {
    void errAgent.driver.start();
    await tick(20);
    const rejected = await steerAntigravityRun('run-chat-steer-err', 'should fail cleanly', [], { sameTurnOnly: true });
    assert.equal(rejected, false, 'sameTurnOnly steer returns false on immediate JSON-RPC error');
    assert.equal(errAgent.events.fatal, null, 'rejected sameTurnOnly steer does not fail the running turn');
    activePrompt.resolve({ stopReason: 'end_turn' });
    await tick(40);
    assert.equal(errAgent.events.turnEnds.length, 1, 'original turn still finishes normally');
  } finally {
    antigravityRunDrivers.delete('run-chat-steer-err');
  }

  // 3. agent:steerTurn IPC must not short-circuit sameTurnOnly before non-Codex providers.
  const agentTurnsSrc = fs.readFileSync(
    path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/main/ipc/agent-turns.js'),
    'utf8'
  );
  assert.doesNotMatch(agentTurnsSrc, /if\s*\(\s*codexResult\s*\|\|\s*options\?\.sameTurnOnly\s*\)/);
  assert.match(agentTurnsSrc, /steerAntigravityRun\(runId,\s*text,\s*attachments,\s*\{\s*sameTurnOnly:\s*options\?\.sameTurnOnly === true(?:,\s*[^}]*)?\s*\}\)/);
});

await check('fake: /goal marker split across chunks is hidden', async () => {
  const prompt = deferred();
  const agent = fakeAgent({ respond: baseRespond([prompt]), promptText: '/goal make it' });
  void agent.driver.start();
  await tick(20);
  for (const text of ['Done.', '\n<!--', ' GOAL_COMP', 'LETE -->']) agent.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  prompt.resolve({ stopReason: 'end_turn' });
  await tick(4500);
  assert.equal(agent.events.text, 'Done.');
  assert.equal(agent.events.turnEnds.length, 1);
});

await check('fake: a failed subagent launch does not hold the turn open', async () => {
  const prompt = deferred();
  const agent = fakeAgent({ respond: baseRespond([prompt]) });
  void agent.driver.start();
  await tick(20);
  agent.notify({ sessionUpdate: 'tool_call', toolCallId: 'sub-1', name: 'invoke_subagent', kind: 'other', status: 'in_progress', rawInput: { Role: 'Helper', Prompt: 'do it' } });
  agent.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-1', name: 'invoke_subagent', status: 'failed' });
  prompt.resolve({ stopReason: 'end_turn' });
  await tick(5500);
  assert.deepEqual(agent.events.done, [['sub-1', { status: 'error' }]]);
  assert.equal(agent.events.turnEnds.length, 1);
});

await check('fake: a backgrounded command keeps the turn open until the woken reply ends', async () => {
  // agy's on-disk session under a throwaway HOME (antigravityBrainDir reads it per call).
  const realHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fake-home-'));
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const generatedDir = path.join(home, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated');
  fs.mkdirSync(path.join(generatedDir, 'logs'), { recursive: true });
  const transcript = path.join(generatedDir, 'logs', 'transcript.jsonl');
  const step = (entry) => fs.appendFileSync(transcript, `${JSON.stringify(entry)}\n`);
  process.env.HOME = home;
  try {
    const prompt = deferred();
    const respond = baseRespond([prompt]);
    const agent = fakeAgent({ respond: (method, params) => (method === 'session/new' ? { sessionId } : respond(method, params)) });
    void agent.driver.start();
    await tick(20);
    const command = { toolCallId: 'cmd-1', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'durango-code ws new x', WaitMsBeforeAsync: 10000 } };
    agent.notify({ sessionUpdate: 'tool_call', ...command, status: 'in_progress' });
    step({ step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: {} }] });
    step({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: x/task-2' });
    step({ step_index: 3, type: 'PLANNER_RESPONSE', content: "I'll continue once it finishes." });
    agent.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: "I'll continue once it finishes." } });
    prompt.resolve({ stopReason: 'end_turn' });
    await tick(4000);
    assert.equal(agent.events.turnEnds.length, 0, 'waits while the background command runs');

    // The command finishes; agy delivers the notice and the model thinks silently.
    agent.notify({ sessionUpdate: 'tool_call_update', ...command, status: 'completed', rawOutput: { output: 'ready', exit_code: 0 } });
    step({ step_index: 4, type: 'SYSTEM_MESSAGE', content: 'Task finished' });
    await tick(4500);
    assert.equal(agent.events.turnEnds.length, 0, 'waits for the woken reply past the quiet period');

    // Its reply runs a tool, then is silent again before the next model step.
    agent.notify({ sessionUpdate: 'tool_call', toolCallId: 'edit-1', name: 'write_file', kind: 'edit', status: 'in_progress' });
    agent.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', name: 'write_file', kind: 'edit', status: 'completed' });
    agent.notify({ sessionUpdate: 'usage_update', used: 1, size: 2 });
    step({ step_index: 5, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: {} }] });
    step({ step_index: 6, type: 'GENERIC', status: 'DONE', content: 'edited' });
    await tick(4500);
    assert.equal(agent.events.turnEnds.length, 0, 'waits between the steps of the woken reply');

    agent.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Edits done.' } });
    agent.notify({ sessionUpdate: 'usage_update', used: 2, size: 2 });
    step({ step_index: 7, type: 'PLANNER_RESPONSE', content: 'Edits done.' });
    await tick(4500);
    assert.equal(agent.events.turnEnds.length, 1, 'ends once the reply has finished');
    assert.match(agent.events.text, /Edits done\.$/);
  } finally {
    process.env.HOME = realHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await check('fake: a finished background command with no reply ends the turn', async () => {
  const prompt = deferred();
  const agent = fakeAgent({ respond: baseRespond([prompt]) });
  void agent.driver.start();
  await tick(20);
  const command = { toolCallId: 'cmd-1', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'sleep 1' } };
  agent.notify({ sessionUpdate: 'tool_call', ...command, status: 'in_progress' });
  prompt.resolve({ stopReason: 'end_turn' });
  await tick(1500);
  agent.notify({ sessionUpdate: 'tool_call_update', ...command, status: 'completed' });
  await tick(4500);
  assert.equal(agent.events.turnEnds.length, 1);
});

// agy's session database (conversations/<id>.db) under a throwaway HOME.
const withAgyHome = async (fn) => {
  const realHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fake-home-'));
  const { DatabaseSync } = await import('node:sqlite');
  const databases = [];
  const conversation = (id) => {
    const dir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
    fs.mkdirSync(dir, { recursive: true });
    const database = new DatabaseSync(path.join(dir, `${id}.db`));
    database.exec('CREATE TABLE IF NOT EXISTS steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob)');
    databases.push(database);
    return {
      step: (idx, status, type = 132, payload = null) =>
        database
          .prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)')
          .run(idx, type, status, payload !== null ? Buffer.from(String(payload), 'utf8') : null),
    };
  };
  process.env.HOME = home;
  try {
    await fn({ home, conversation });
  } finally {
    process.env.HOME = realHome;
    for (const database of databases) database.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
};

await check("fake: a background command holds the turn for as long as agy's step runs, with no idle limit", async () => {
  await withAgyHome(async ({ conversation }) => {
    const sessionId = '21111111-2222-4333-8444-555555555555';
    const session = conversation(sessionId);
    // A step an earlier, killed run left RUNNING doesn't hold this turn.
    session.step(0, 2);
    const prompt = deferred();
    const respond = baseRespond([prompt]);
    const agent = fakeAgent({ respond: (method, params) => (method === 'session/new' ? { sessionId } : respond(method, params)) });
    void agent.driver.start();
    await tick(20);
    const command = { toolCallId: 'cmd-1', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'bun run deploy' } };
    agent.notify({ sessionUpdate: 'tool_call', ...command, status: 'in_progress' });
    session.step(1, 3, 15);
    session.step(2, 2);
    session.step(3, 3, 15);
    prompt.resolve({ stopReason: 'end_turn' });
    await tick(4500);
    assert.equal(agent.events.turnEnds.length, 0, 'waits while the command step runs');

    // ACP says done (or its update was lost) while agy's own step still runs.
    agent.notify({ sessionUpdate: 'tool_call_update', ...command, status: 'completed' });
    await tick(4500);
    assert.equal(agent.events.turnEnds.length, 0, "agy's step, not the ACP view, decides");

    session.step(2, 3);
    await tick(4500);
    assert.equal(agent.events.turnEnds.length, 1, 'ends once the step is done and all is quiet');
    assert.doesNotMatch(agent.events.text, /Stopped waiting/);
  });
});

await check('fake: a command the ACP view missed still holds the turn', async () => {
  await withAgyHome(async ({ conversation }) => {
    const sessionId = '31111111-2222-4333-8444-555555555555';
    const session = conversation(sessionId);
    const prompt = deferred();
    const respond = baseRespond([prompt]);
    const agent = fakeAgent({ respond: (method, params) => (method === 'session/new' ? { sessionId } : respond(method, params)) });
    void agent.driver.start();
    await tick(20);
    session.step(0, 3, 15);
    session.step(1, 2);
    prompt.resolve({ stopReason: 'end_turn' });
    await tick(4500);
    assert.equal(agent.events.turnEnds.length, 0);
    session.step(1, 6); // CANCELED
    await tick(4500);
    assert.equal(agent.events.turnEnds.length, 1);
  });
});

await check('fake: a subagent waiting on an approval is reported stalled; other work is not cut short', async () => {
  await withAgyHome(async ({ home, conversation }) => {
    const sessionId = '41111111-2222-4333-8444-555555555555';
    const childId = '51111111-2222-4333-8444-555555555555';
    const brain = (id, ...parts) => path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', ...parts);
    fs.mkdirSync(brain(sessionId, 'subagents'), { recursive: true });
    fs.mkdirSync(brain(childId, 'messages'), { recursive: true });
    fs.writeFileSync(brain(sessionId, 'subagents', `${childId}.json`), JSON.stringify({ conversationId: childId, state: 'SUBAGENT_STATE_ALIVE' }));
    fs.writeFileSync(
      brain(childId, 'messages', 'launch.json'),
      JSON.stringify({ id: 'launch', sender: sessionId, sourceMetadata: { tool: { toolCall: { id: 'sub-1' } } } })
    );
    const session = conversation(sessionId);
    const child = conversation(childId);
    const prompt = deferred();
    const respond = baseRespond([prompt]);
    const agent = fakeAgent({
      respond: (method, params) => (method === 'session/new' ? { sessionId } : respond(method, params)),
      accessMode: 'workspace-write',
    });
    void agent.driver.start();
    await tick(20);
    agent.notify({ sessionUpdate: 'tool_call', toolCallId: 'sub-1', name: 'invoke_subagent', kind: 'other', status: 'in_progress', rawInput: { Role: 'Helper', Prompt: 'do it' } });
    agent.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-1', name: 'invoke_subagent', status: 'completed' });
    session.step(0, 3, 15);
    session.step(1, 2); // the parent's own background command
    child.step(0, 3, 15);
    child.step(1, 9); // WAITING on an approval
    prompt.resolve({ stopReason: 'end_turn' });
    await tick(4000);
    assert.deepEqual(agent.events.done, [['sub-1', { status: 'error' }]], 'the waiting child is stalled');
    assert.equal(agent.events.turnEnds.length, 0, "the parent's command still holds the turn");
    session.step(1, 3);
    await tick(4500);
    assert.equal(agent.events.turnEnds.length, 1);
    assert.match(agent.events.notice, /subagent stopped: it needed an approval/);
    assert.doesNotMatch(agent.events.text, /subagent stopped/, 'keep app notices separate from model replies');
  });
});

await check('fake: grouped model sends resolved flat id and falls back to model + thought_level config options', async () => {
  const groupedModel = {
    providerId: 'antigravity',
    slug: 'gemini-4-neon',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
  };
  const firstPrompt = deferred();
  const direct = fakeAgent({
    respond: baseRespond([firstPrompt]),
    model: groupedModel,
    reasoningEffort: 'xhigh',
  });
  void direct.driver.start();
  await tick(20);
  assert.deepEqual(
    direct.sent.find((message) => message.method === 'session/set_model')?.params,
    { sessionId: 'sess-1', modelId: 'gemini-4-neon-xhigh' }
  );
  firstPrompt.resolve({ stopReason: 'end_turn' });
  await tick(20);

  const fallbackPrompt = deferred();
  const fallback = fakeAgent({
    model: groupedModel,
    reasoningEffort: 'low',
    respond: (method, params) => {
      if (method === 'session/set_model') return { error: { code: -32602, message: 'unknown flat id' } };
      return baseRespond([fallbackPrompt])(method, params);
    },
  });
  void fallback.driver.start();
  await tick(20);
  assert.deepEqual(
    fallback.sent
      .filter((message) => message.method === 'session/set_config_option')
      .map((message) => [message.params.configId, message.params.value]),
    [
      ['model', 'gemini-4-neon'],
      ['thought_level', 'low'],
    ]
  );
  fallbackPrompt.resolve({ stopReason: 'end_turn' });
  await tick(20);
});

await check('fake: dispose stops a pending settle wait', async () => {
  const prompt = deferred();
  const agent = fakeAgent({ respond: baseRespond([prompt]), promptText: '/goal x' });
  void agent.driver.start();
  await tick(20);
  prompt.resolve({ stopReason: 'end_turn' });
  await tick(20);
  agent.driver.dispose();
  await tick(4500);
  assert.equal(agent.events.turnEnds.length, 0);
  assert.equal(agent.events.fatal, null);
});

await check('fake: 502 Bad Gateway and mid-turn 404 error classification', () => {
  const badGateway = antigravityFailureFromErrorText('Error 502, Message: bad gateway, Status: 502 Bad Gateway');
  assert.match(badGateway.message, /bad gateway \(502 Bad Gateway, HTTP 502\)/);
  assert.equal(badGateway.retryable, true);
  const midTurn404 = antigravityFailureFromErrorText('Error 404, Message: edge blip, Status: NOT_FOUND', { reachedModel: true });
  assert.equal(midTurn404.retryable, true);
  assert.equal(midTurn404.resumeWith, 'continue');
  assert.doesNotMatch(midTurn404.message, /can't use this model/);
});

await check('fake: native systemPrompt.append via session/new _meta, warm dedup, and fallback', async () => {
  const sessionState = {
    initialized: null,
    sessionId: null,
    currentModelKey: null,
    currentModeId: null,
    availableModes: [],
    systemPromptAppendApplied: null,
  };
  let reqId = 1;
  const prompt1 = deferred();
  const withAppend = fakeAgent({
    promptText: 'do work',
    systemPromptAppend: '[Orion general instructions]\nuse bun\n[/Orion general instructions]',
    sessionState,
    nextRequestId: () => reqId++,
    respond: (method) => {
      if (method === 'initialize') {
        return {
          agentInfo: { name: 'agy', version: '1.5.15' },
          agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
        };
      }
      return baseRespond([prompt1])(method);
    },
  });
  void withAppend.driver.start();
  await tick(20);
  const newReq = withAppend.sent.find((m) => m.method === 'session/new');
  assert.equal(newReq?.params?._meta?.antigravity?.systemPrompt?.append, '[Orion general instructions]\nuse bun\n[/Orion general instructions]');
  const promptReq = withAppend.sent.find((m) => m.method === 'session/prompt');
  assert.equal(promptReq?.params?.prompt?.[0]?.text, 'do work');
  prompt1.resolve({ stopReason: 'end_turn' });
  await tick(20);

  // Turn 2 on the same warm session with unchanged standing instructions stays clean (no duplication).
  const promptWarmSame = deferred();
  const warmSame = fakeAgent({
    promptText: 'follow up',
    resumeSessionId: sessionState.sessionId,
    systemPromptAppend: '[Orion general instructions]\nuse bun\n[/Orion general instructions]',
    sessionState,
    nextRequestId: () => reqId++,
    respond: (method) => (method === 'session/prompt' ? promptWarmSame.promise : {}),
  });
  void warmSame.driver.start();
  await tick(20);
  assert.equal(
    warmSame.sent.find((m) => m.method === 'session/prompt')?.params?.prompt?.[0]?.text,
    'follow up',
    'warm follow-up with unchanged systemPromptAppend does not duplicate instructions into user prompt'
  );
  promptWarmSame.resolve({ stopReason: 'end_turn' });
  await tick(20);

  // Turn 3 on the same warm session with changed standing instructions folds the new instructions in.
  const promptWarmChanged = deferred();
  const warmChanged = fakeAgent({
    promptText: 'follow up 2',
    resumeSessionId: sessionState.sessionId,
    systemPromptAppend: '[Orion general instructions]\nuse pnpm\n[/Orion general instructions]',
    sessionState,
    nextRequestId: () => reqId++,
    respond: (method) => (method === 'session/prompt' ? promptWarmChanged.promise : {}),
  });
  void warmChanged.driver.start();
  await tick(20);
  assert.match(
    warmChanged.sent.find((m) => m.method === 'session/prompt')?.params?.prompt?.[0]?.text ?? '',
    /use pnpm[\s\S]*follow up 2/,
    'warm follow-up with updated systemPromptAppend delivers the updated instructions'
  );
  promptWarmChanged.resolve({ stopReason: 'end_turn' });
  await tick(20);

  const prompt2 = deferred();
  const fallback = fakeAgent({
    promptText: '/plan build it',
    systemPromptAppend: '[Orion general instructions]\nuse bun',
    respond: baseRespond([prompt2]),
  });
  void fallback.driver.start();
  await tick(20);
  const fallbackPrompt = fallback.sent.find((m) => m.method === 'session/prompt')?.params?.prompt?.[0]?.text;
  assert.ok(fallbackPrompt.startsWith('/plan build it\n\n[Orion general instructions]'), 'slash command stays at byte 0 on fallback');
  prompt2.resolve({ stopReason: 'end_turn' });
  await tick(20);
});

await check('fake: interactive interaction_* question and generalized elicitation', async () => {
  const prompt = deferred();
  const seenRequests = [];
  const agent = fakeAgent({
    respond: baseRespond([prompt]),
    onUserInput: (driver) => {
      for (const req of driver.getUserInputs()) {
        seenRequests.push(req);
        if (req.requestId === 'iq1') driver.answerUserInput('iq1', { interaction_1: ['Option B'] });
        if (req.requestId === 'el2') driver.answerUserInput('el2', { confirm: ['Yes'], count: ['42'], choice: ['beta'] });
      }
    },
  });
  void agent.driver.start();
  await tick(20);
  agent.ask('dismiss-choice', 'session/request_permission', {
    toolCall: { toolCallId: 'interaction_discard', title: 'Pick one' },
    options: [{ optionId: 'opt_a', name: 'Option A', kind: 'allow_once' }],
  });
  agent.ask('dismiss-form', 'elicitation/create', {
    mode: 'form', message: 'Details',
    requestedSchema: { type: 'object', properties: { note: { type: 'string' } } },
  });
  assert.equal(agent.driver.dismissUserInput('dismiss-choice'), true);
  assert.equal(agent.driver.dismissUserInput('dismiss-form'), true);
  assert.deepEqual(agent.answers.find((a) => a.id === 'dismiss-choice')?.result, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(agent.answers.find((a) => a.id === 'dismiss-form')?.result, { action: 'cancel' });
  agent.ask('iq1', 'session/request_permission', {
    toolCall: { toolCallId: 'interaction_1', title: 'Pick one' },
    options: [
      { optionId: 'opt_a', name: 'Option A', kind: 'allow_once' },
      { optionId: 'opt_b', name: 'Option B', kind: 'allow_once' },
    ],
  });
  agent.ask('el2', 'elicitation/create', {
    mode: 'form',
    message: 'Details',
    requestedSchema: {
      type: 'object',
      required: ['confirm', 'count', 'choice'],
      properties: {
        confirm: { type: 'boolean', title: 'Proceed?' },
        count: { type: 'integer', title: 'Count' },
        choice: { type: 'string', title: 'Mode', enum: ['alpha', 'beta'] },
      },
    },
  });
  await tick(20);
  assert.deepEqual(agent.answers.find((a) => a.id === 'iq1')?.result, {
    outcome: { outcome: 'selected', optionId: 'opt_b' },
  });
  assert.deepEqual(agent.answers.find((a) => a.id === 'el2')?.result, {
    action: 'accept',
    content: { confirm: true, count: 42, choice: 'beta' },
  });
  prompt.resolve({ stopReason: 'end_turn' });
  await tick(20);
});

await check('fake: native auto mode and interactive approval card with agy.security.warning', async () => {
  const prompt = deferred();
  const capturedApprovals = [];
  const agent = fakeAgent({
    accessMode: 'auto',
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { name: 'agy', version: '1.5.15' }, agentCapabilities: {} };
      if (method === 'session/new') {
        return { sessionId: 'sess-auto', modes: { availableModes: [{ id: 'default' }, { id: 'auto' }] } };
      }
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return prompt.promise;
      return {};
    },
    onUserInput: (driver) => {
      for (const req of driver.getUserInputs()) {
        capturedApprovals.push(req);
        if (req.requestId === 'ap1') {
          assert.equal(driver.dismissUserInput('ap1'), false);
          driver.answerUserInput('ap1', { permission: ['Allow for this thread'] });
        }
        if (req.requestId === 'ap2') driver.answerUserInput('ap2', { permission: ['Deny'] });
      }
    },
  });
  void agent.driver.start();
  await tick(20);
  assert.equal(agent.sent.find((m) => m.method === 'session/set_mode')?.params?.modeId, 'auto');
  // Orion MCP tools pre-approve even in auto mode.
  agent.ask('ap_orion', 'session/request_permission', {
    toolCall: { toolCallId: 't0', name: 'mcp_orion_read_thread', kind: 'other' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
  });
  // Escalated shell command raises ApprovalCard with agy.security.warning.
  agent.ask('ap1', 'session/request_permission', {
    toolCall: { toolCallId: 't1', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'rm -rf ./dist' } },
    options: [
      { optionId: 'allow_1', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow_all', name: 'Allow always', kind: 'allow_always', _meta: { 'agy.security.warning': { message: 'Allows shell commands for this thread.' } } },
      { optionId: 'deny_1', name: 'Deny', kind: 'reject_once' },
    ],
  });
  agent.ask('ap2', 'session/request_permission', {
    toolCall: { toolCallId: 't2', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'curl evil.test' } },
    options: [
      { optionId: 'allow_1', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'deny_1', name: 'Deny', kind: 'reject_once' },
    ],
  });
  await tick(20);
  assert.equal(agent.answers.find((a) => a.id === 'ap_orion')?.result?.outcome?.optionId, 'allow');
  assert.equal(agent.answers.find((a) => a.id === 'ap1')?.result?.outcome?.optionId, 'allow_all');
  assert.equal(agent.answers.find((a) => a.id === 'ap2')?.result?.outcome?.optionId, 'deny_1');
  const card = capturedApprovals.find((r) => r.requestId === 'ap1')?.approval;
  assert.equal(card?.allowForThread, true);
  assert.match(card?.warning ?? '', /Allows shell commands/);
  prompt.resolve({ stopReason: 'end_turn' });
  await tick(20);
});

await check('fake: HTTP MCP selection, session/resume preference, and warm session reuse', async () => {
  const stdioServers = [{ name: 'orion', command: 'node', args: ['shim.cjs'], env: [] }];
  const httpServers = [{ type: 'http', name: 'orion', url: 'http://127.0.0.1:12345/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok' }] }];
  const sessionState = { initialized: null, sessionId: null, currentModelKey: null, currentModeId: null, availableModes: [] };
  let reqId = 1;
  const prompt1 = deferred();
  const cold = fakeAgent({
    resumeSessionId: 'sess-prev',
    mcpServers: stdioServers,
    httpMcpServers: httpServers,
    sessionState,
    nextRequestId: () => reqId++,
    respond: (method) => {
      if (method === 'initialize') {
        return {
          agentInfo: { name: 'agy', version: '1.5.15' },
          agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } },
        };
      }
      if (method === 'session/resume') return { sessionId: 'sess-prev' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return prompt1.promise;
      return {};
    },
  });
  void cold.driver.start();
  await tick(20);
  const resumeReq = cold.sent.find((m) => m.method === 'session/resume');
  assert.ok(resumeReq, 'uses session/resume when advertised');
  assert.equal(resumeReq.params.mcpServers[0].type, 'http', 'selects HTTP MCP when advertised');
  prompt1.resolve({ stopReason: 'end_turn' });
  await tick(20);

  // Second turn on the same warm sessionState skips initialize, session/resume, set_model, set_mode!
  const prompt2 = deferred();
  const warm = fakeAgent({
    resumeSessionId: 'sess-prev',
    mcpServers: stdioServers,
    httpMcpServers: httpServers,
    sessionState,
    nextRequestId: () => reqId++,
    respond: (method) => (method === 'session/prompt' ? prompt2.promise : {}),
  });
  void warm.driver.start();
  await tick(20);
  assert.deepEqual(warm.sent.map((m) => m.method), ['session/prompt'], 'warm turn sends only session/prompt');
  assert.ok(warm.sent[0].id > cold.sent.at(-1).id, 'request ids stay monotonic across turns');
  prompt2.resolve({ stopReason: 'end_turn' });
  await tick(20);
});

await check('fake: IsDaemon does not hold turn open; schedule does; cancel sends session/cancel', async () => {
  const promptDaemon = deferred();
  const daemonAgent = fakeAgent({ respond: baseRespond([promptDaemon]) });
  void daemonAgent.driver.start();
  await tick(20);
  daemonAgent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'd1',
    name: 'run_command',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { CommandLine: 'bun dev', IsDaemon: true },
  });
  promptDaemon.resolve({ stopReason: 'end_turn' });
  await tick(50);
  assert.equal(daemonAgent.events.turnEnds.length, 1, 'daemon command finishes immediately after prompt');

  const promptCancel = deferred();
  const cancelAgent = fakeAgent({ respond: baseRespond([promptCancel]) });
  void cancelAgent.driver.start();
  await tick(20);
  const cancelling = cancelAgent.driver.cancel();
  await tick(20);
  assert.ok(cancelAgent.sent.some((m) => m.method === 'session/cancel'), 'cancel sends session/cancel notification');
  promptCancel.resolve({ stopReason: 'cancelled' });
  assert.equal(await cancelling, true);
});

await check('fake: handshake timeout, inactivity timeout, slash commands, pre-edit unified diff & sanitization', async () => {
  // Handshake timeout
  const hung = fakeAgent({
    handshakeTimeoutMs: 50,
    respond: () => new Promise(() => {}),
  });
  void hung.driver.start();
  await tick(100);
  assert.match(hung.events.fatal ?? '', /Timed out waiting for Antigravity \(initialize\)/);

  // Inactivity timeout
  const silent = fakeAgent({
    promptInactivityTimeoutMs: 120,
    respond: baseRespond([deferred()]),
  });
  void silent.driver.start();
  await tick(350);
  assert.match(silent.events.fatal ?? '', /stopped responding/);

  // Slash commands + pre-edit diff + payload sanitization
  const sampleFile = path.join(fakeWorkspace, 'diff-target.txt');
  fs.writeFileSync(sampleFile, Array.from({ length: 12 }, (_, i) => `line${i + 1}`).join('\n') + '\n');
  const p = deferred();
  const agent = fakeAgent({ respond: baseRespond([p]) });
  void agent.driver.start();
  await tick(20);
  agent.notify({
    sessionUpdate: 'available_commands_update',
    availableCommands: [{ name: 'compact', description: 'Summarize', input: { hint: '[focus]' } }],
  });
  assert.deepEqual(agent.events.slashCommands[0], [{ name: 'compact', description: 'Summarize', argumentHint: '[focus]' }]);

  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'ed1',
    name: 'replace_file_content',
    kind: 'edit',
    status: 'pending',
    rawInput: {
      TargetFile: sampleFile,
      StartLine: 7,
      EndLine: 9,
      TargetContent: 'line8\nline9',
      ReplacementContent: 'line8-edited\nline9',
      Preview: 'data:image/png;base64,AAAA',
    },
  });
  await tick(20);
  const edActivity = agent.events.activities.get('ed1');
  assert.match(edActivity?.diff?.patch ?? '', /@@ -5,7 \+5,7 @@/);
  assert.match(edActivity?.diff?.patch ?? '', /-line8\n\+line8-edited/);
  assert.doesNotMatch(edActivity?.input ?? '', /data:image\/png/);
  p.resolve({ stopReason: 'end_turn' });
  await tick(20);
});

await check('session manager: reuses warm process and rebinds MCP across turns, disposes cleanly', async () => {
  let spawns = 0;
  let mcpCreates = 0;
  let mcpRebinds = 0;
  let mcpReleases = 0;
  let kills = 0;
  const makeChild = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.writes = [];
    child.stdin = {
      write: (line) => {
        child.writes.push(line);
        try {
          const msg = JSON.parse(line);
          if (msg.method === 'session/close' && msg.id !== undefined) {
            queueMicrotask(() => {
              child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
            });
          }
        } catch {}
        return true;
      },
    };
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    return child;
  };
  const manager = createAntigravitySessionManager({
    spawnProcess: () => {
      spawns += 1;
      return makeChild();
    },
    terminateProcess: async (child) => {
      kills += 1;
      child.killed = true;
      child.emit('close', 0, null);
    },
    idleTimeoutMs: 5000,
  });
  const createMcp = async () => {
    mcpCreates += 1;
    return {
      rebindTurn: () => {
        mcpRebinds += 1;
      },
      release: () => {
        mcpReleases += 1;
      },
    };
  };
  const lease1 = await manager.acquire({
    threadId: 't-warm',
    cwd: fakeWorkspace,
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp', '--dangerously-skip-permissions'],
    createMcp,
    rebindMcp: (m) => m.rebindTurn(),
  });
  assert.equal(lease1.reused, false);
  lease1.entry.initialized = { agentVersion: '1.5.15', agentCapabilities: {} };
  lease1.entry.sessionId = 's-1';
  await lease1.release({ keepAlive: true });
  assert.equal(kills, 0);
  assert.equal(mcpReleases, 0);

  const lease2 = await manager.acquire({
    threadId: 't-warm',
    cwd: fakeWorkspace,
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp', '--dangerously-skip-permissions'],
    resumeSessionId: 's-1',
    createMcp,
    rebindMcp: (m) => m.rebindTurn(),
  });
  assert.equal(lease2.reused, true);
  assert.equal(spawns, 1);
  assert.equal(mcpCreates, 1);
  assert.equal(mcpRebinds, 1);
  await lease2.release({ keepAlive: true });

  assert.equal(await manager.disposeThread('t-warm'), true);
  assert.ok(
    lease1.child.writes.some((w) => w.includes('"session/close"') && w.includes('"s-1"')),
    'session manager sends session/close before terminating warm process'
  );
  assert.equal(kills, 1);
  assert.equal(mcpReleases, 1);
});

await check('ACP model probe: discovers per-model thought_level options and cleans up session files', async () => {
  const removed = [];
  const probeMethods = [];
  let terminated = 0;
  const modelOptions = [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    { value: 'gemini-pro-orchestrator', name: 'Orchestrator' },
    { value: 'gemini-pro-orchestrator-alt', name: 'Orchestrator' },
  ];
  const makeConfig = (currentModel, thoughtLevels, currentThought) => [
    { id: 'model', category: 'model', type: 'select', currentValue: currentModel, options: modelOptions },
    ...(thoughtLevels
      ? [{
          id: 'thought_level',
          category: 'thought_level',
          type: 'select',
          currentValue: currentThought,
          options: thoughtLevels.map((v) => ({ value: v, name: v })),
        }]
      : []),
  ];

  const models = await probeAntigravityModelsOverAcp({
    spawnProcess: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stderr.resume = () => {};
      child.stdin = {
        write: (line) => {
          const msg = JSON.parse(line);
          probeMethods.push(msg.method);
          queueMicrotask(() => {
            if (msg.method === 'initialize') {
              child.stdout.emit(
                'data',
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    agentInfo: { version: '1.5.19' },
                    agentCapabilities: { auth: { logout: {} } },
                    authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
                  },
                })}\n`
              );
            } else if (msg.method === 'session/new') {
              child.stdout.emit(
                'data',
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    sessionId: 'probe-sess-1',
                    configOptions: makeConfig('gemini-4-neon', ['low', 'medium', 'high', 'xhigh'], 'high'),
                    _meta: {
                      antigravity: {
                        tier: { name: 'Google AI Ultra', id: 'g1-ultra-tier', upgradeUri: '' },
                      },
                    },
                  },
                })}\n`
              );
            } else if (msg.method === 'session/set_config_option') {
              const value = msg.params?.value;
              const configOptions =
                value === 'gemini-4-carbon'
                  ? makeConfig('gemini-4-carbon', ['low', 'medium', 'high'], 'medium')
                  : makeConfig(value, null, null);
              child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions } })}\n`);
            } else if (msg.method === 'session/close') {
              assert.equal(terminated, 0, 'probe sends session/close before terminateProcess');
              assert.equal(msg.params?.sessionId, 'probe-sess-1');
              child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
            }
          });
          return true;
        },
      };
      return child;
    },
    terminateProcess: async () => {
      terminated += 1;
    },
    removeSessionFiles: async (info) => {
      removed.push(info);
    },
    fallbackGroupRows: groupAntigravityModelRows,
  });

  assert.equal(models.length, 4);
  assert.deepEqual(models[0].reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(models[0].defaultReasoningEffort, 'high');
  assert.equal(models[0].favorite, true);
  assert.deepEqual(models[1].reasoningEfforts, ['low', 'medium', 'high']);
  assert.equal(models[1].defaultReasoningEffort, 'medium');
  assert.equal(models[2].reasoningEfforts, undefined, 'non-thinking model has no reasoningEfforts');
  assert.equal(models[3].label, 'Orchestrator (gemini-pro-orchestrator-alt)', 'disambiguates duplicate model labels');
  assert.ok(probeMethods.includes('session/close'), 'probe sent session/close');
  assert.equal(terminated, 1);
  assert.equal(removed.length, 1);
  assert.equal(removed[0].sessionId, 'probe-sess-1');
  const cachedInfo = getCachedAntigravityAcpInfo();
  assert.deepEqual(cachedInfo.planTier, { name: 'Google AI Ultra', id: 'g1-ultra-tier', upgradeUri: null });
  assert.equal(cachedInfo.supportsLogout, true);
  assert.deepEqual(cachedInfo.authMethods.map((m) => m.id), ['oauth-personal']);
  clearCachedAntigravityAcpInfo();

  // Legacy fallback when configOptions lacks a model selector
  const legacy = buildAntigravityModelsFromAcpProbe(
    {
      models: {
        availableModels: [
          { modelId: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' },
          { modelId: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' },
        ],
      },
    },
    new Map(),
    { fallbackGroupRows: groupAntigravityModelRows }
  );
  assert.equal(legacy.length, 1);
  assert.deepEqual(legacy[0].reasoningEfforts, ['low', 'high']);
});

await check('fake: transient error auto-retries once with Continue and surfaces retryable metadata when exhausted', async () => {
  await withAgyHome(async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const convDir = path.join(antigravityCliHome(), 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const sid1 = `agy-retry-ok-${process.pid}-${Date.now()}`;
  const dbPath1 = path.join(convDir, `${sid1}.db`);
  const db1 = new DatabaseSync(dbPath1);
  db1.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)');
  let promptCalls1 = 0;
  try {
    const agent1 = fakeAgent({
      promptText: 'finish task',
      maxTransientRetries: 1,
      transientRetryDelayMs: 10,
      respond: (method) => {
        if (method === 'initialize') return { agentInfo: { version: '1.5.15' }, agentCapabilities: {} };
        if (method === 'session/new') return { sessionId: sid1 };
        if (method === 'session/set_model' || method === 'session/set_mode') return {};
        if (method === 'session/prompt') {
          promptCalls1 += 1;
          if (promptCalls1 === 1) {
            agent1.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 1.' } });
            db1
              .prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)')
              .run(1, 15, 3, Buffer.from('partial'));
            db1
              .prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)')
              .run(2, 17, 3, Buffer.from('Error 502, Message: bad gateway, Status: 502 Bad Gateway'));
            return { stopReason: 'end_turn' };
          }
          agent1.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 2 done.' } });
          db1
            .prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)')
            .run(3, 15, 3, Buffer.from('done'));
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    });
    await agent1.driver.start();
    await tick(60);
    assert.equal(promptCalls1, 2, 'auto-retried transient 502 once');
    assert.equal(agent1.events.fatal, null, 'recovered cleanly without fatal');
    assert.equal(agent1.events.turnEnds.length, 1);
    assert.match(agent1.events.text, /Part 1\.[\s\S]*Part 2 done\./);
    const promptReqs = agent1.sent.filter((m) => m.method === 'session/prompt');
    assert.equal(promptReqs[1]?.params?.prompt?.[0]?.text, 'Continue.', 'auto-retry sends Continue. after partial progress');
  } finally {
    db1.close();
    fs.rmSync(dbPath1, { force: true });
  }

  // When retries are exhausted, onFatal receives retryable + resumeWith metadata for the UI button.
  const sid2 = `agy-retry-fail-${process.pid}-${Date.now()}`;
  const dbPath2 = path.join(convDir, `${sid2}.db`);
  const db2 = new DatabaseSync(dbPath2);
  db2.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)');
  let promptCalls2 = 0;
  try {
    const agent2 = fakeAgent({
      promptText: 'do work',
      maxTransientRetries: 1,
      transientRetryDelayMs: 10,
      respond: (method) => {
        if (method === 'initialize') return { agentInfo: { version: '1.5.15' }, agentCapabilities: {} };
        if (method === 'session/new') return { sessionId: sid2 };
        if (method === 'session/set_model' || method === 'session/set_mode') return {};
        if (method === 'session/prompt') {
          promptCalls2 += 1;
          const base = promptCalls2 * 2;
          db2
            .prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)')
            .run(base - 1, 15, 3, Buffer.from('step'));
          db2
            .prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)')
            .run(base, 17, 3, Buffer.from('Error 404, Message: not found, Status: NOT_FOUND'));
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    });
    await agent2.driver.start();
    await tick(60);
    assert.equal(promptCalls2, 2, 'tried initial prompt + 1 auto-retry');
    assert.match(agent2.events.fatal ?? '', /HTTP 404/);
    assert.deepEqual(agent2.events.fatalMeta, { retryable: true, resumeWith: 'continue' });
  } finally {
    db2.close();
    fs.rmSync(dbPath2, { force: true });
  }
  });
});

await check('fake: review regressions (elicitation typing/bounds/optional, ordinary tool vs daemon, keep-warm finishDriverRun)', async () => {
  // 1. Elicitation preserves numeric enum types, enforces scalar anyOf & numeric bounds, and propagates optional required flag.
  const p1 = deferred();
  let capturedReq = null;
  const elAgent = fakeAgent({
    respond: baseRespond([p1]),
    onUserInput: (driver) => {
      const list = driver.getUserInputs();
      if (list.length) capturedReq = list[0];
    },
  });
  void elAgent.driver.start();
  await tick(20);
  elAgent.ask('el-typed', 'elicitation/create', {
    message: 'Configure',
    requestedSchema: {
      type: 'object',
      required: ['nums', 'mode', 'retries'],
      properties: {
        nums: { type: 'array', minItems: 1, items: { enum: [1, 2, 3] } },
        mode: { type: 'string', anyOf: [{ const: 'fast', title: 'Fast' }, { const: 'safe', title: 'Safe' }] },
        retries: { type: 'integer', minimum: 1, maximum: 5 },
        note: { type: 'string', title: 'Optional note' },
      },
    },
  });
  await tick(20);
  assert.ok(capturedReq, 'elicitation raised');
  const noteQ = capturedReq.questions.find((q) => q.id === 'note');
  const modeQ = capturedReq.questions.find((q) => q.id === 'mode');
  assert.equal(noteQ?.required, false, 'optional field exposes required: false');
  assert.equal(modeQ?.required, true, 'required field exposes required: true');
  assert.equal(modeQ?.options?.length, 2, 'scalar string anyOf parsed as choice options');

  // Out-of-range number must be rejected without clearing pending question.
  assert.equal(
    elAgent.driver.answerUserInput('el-typed', { nums: ['1'], mode: ['Fast'], retries: ['99'], note: [] }),
    false,
    'rejects number above maximum'
  );
  // Invalid value for scalar anyOf must be rejected without clearing pending question.
  assert.equal(
    elAgent.driver.answerUserInput('el-typed', { nums: ['1'], mode: ['unlisted'], retries: ['3'], note: [] }),
    false,
    'rejects unlisted scalar anyOf value'
  );
  assert.equal(elAgent.driver.getUserInputs().length, 1, 'invalid answers keep question pending');

  // Valid answer with omitted optional field succeeds and preserves numeric type in array.
  assert.equal(
    elAgent.driver.answerUserInput('el-typed', { nums: ['2'], mode: ['Safe'], retries: ['3'], note: [] }),
    true,
    'accepts valid answer with omitted optional field'
  );
  const elReply = elAgent.answers.find((m) => m.id === 'el-typed');
  assert.deepEqual(elReply?.result?.content, { nums: [2], mode: 'safe', retries: 3 });
  p1.resolve({ stopReason: 'end_turn' });
  await tick(20);

  // 2. An ordinary running read_file tool must NOT suppress DB running: 1 (only explicit IsDaemon tools do).
  await withAgyHome(async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const convDir = path.join(antigravityCliHome(), 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const sid = `agy-ordinary-tool-${process.pid}-${Date.now()}`;
  const dbPath = path.join(convDir, `${sid}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)');
  try {
    const p2 = deferred();
    const agent = fakeAgent({
      respond: (method) => {
        if (method === 'initialize') return { agentInfo: { version: '1.5.14' }, agentCapabilities: {} };
        if (method === 'session/new') return { sessionId: sid };
        if (method === 'session/set_model' || method === 'session/set_mode') return {};
        if (method === 'session/prompt') return p2.promise;
        return {};
      },
    });
    void agent.driver.start();
    await tick(20);
    // Ordinary non-daemon read tool still marked running in ACP while DB shows a running background command (idx=1, status=2 RUNNING).
    agent.notify({ sessionUpdate: 'tool_call', toolCallId: 'r1', name: 'read_file', kind: 'read', status: 'in_progress' });
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(1, 5, 2, Buffer.from('bg'));
    p2.resolve({ stopReason: 'end_turn' });
    await tick(50);
    assert.equal(agent.events.turnEnds.length, 0, 'ordinary read tool does not mask DB running background work');
    agent.driver.dispose();
  } finally {
    db.close();
    fs.rmSync(dbPath, { force: true });
  }
  });

  // 3. Round-2 regressions: fresh turn (resumeSessionId: null) never reuses a warm session; LRU cap evicts oldest idle; idle request gets cancelled.
  const makeChild = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.writes = [];
    child.stdin = {
      write: (line) => {
        child.writes.push(line);
        try {
          const msg = JSON.parse(line);
          if (msg.method === 'session/close' && msg.id !== undefined) {
            queueMicrotask(() => {
              child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
            });
          }
        } catch {}
        return true;
      },
    };
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    return child;
  };
  const killedChildren = [];
  const mgr = createAntigravitySessionManager({
    spawnProcess: () => makeChild(),
    terminateProcess: async (child) => {
      killedChildren.push(child);
      child.killed = true;
      child.emit('close', 0, null);
    },
    idleTimeoutMs: 60_000,
    maxIdleSessions: 2,
  });
  const l1 = await mgr.acquire({ threadId: 'edit-t', cwd: fakeWorkspace, accessMode: 'full-access', commandArgs: ['agy', 'acp'] });
  l1.entry.initialized = { agentVersion: '1.5.15', agentCapabilities: {} };
  l1.entry.sessionId = 'sess-old';
  await l1.release({ keepAlive: true });
  // Message edit clears resumeSessionId -> must NOT reuse sess-old!
  const l2 = await mgr.acquire({ threadId: 'edit-t', cwd: fakeWorkspace, accessMode: 'full-access', commandArgs: ['agy', 'acp'], resumeSessionId: null });
  assert.equal(l2.reused, false, 'resumeSessionId: null never reuses a warm session');
  assert.notEqual(l2.child, l1.child, 'fresh child spawned for edited thread');
  l2.entry.initialized = { agentVersion: '1.5.15', agentCapabilities: {} };
  l2.entry.sessionId = 'sess-new';
  await l2.release({ keepAlive: true });
  // Idle agent->client permission request gets cancelled and destroys idle entry.
  l2.child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: {} })}\n`);
  await tick(20);
  assert.ok(l2.child.writes.some((w) => w.includes('"cancelled"') && w.includes('77')), 'idle permission request answered cancelled');
  assert.equal(l2.child.killed, true, 'idle process destroyed after unexpected idle traffic');

  // LRU cap (maxIdleSessions: 2) evicts oldest idle session when 3rd becomes idle.
  for (const tid of ['lru-1', 'lru-2', 'lru-3']) {
    const lx = await mgr.acquire({ threadId: tid, cwd: fakeWorkspace, accessMode: 'full-access', commandArgs: ['agy', 'acp'] });
    lx.entry.initialized = { agentVersion: '1.5.15', agentCapabilities: {} };
    lx.entry.sessionId = `s-${tid}`;
    await lx.release({ keepAlive: true });
    await tick(5);
  }
  assert.equal(mgr.snapshot().count, 2, 'LRU cap bounds idle warm sessions');
  await mgr.shutdown();

  // 5. Warm systemPrompt.append dedup with Turn-1 instructions + memory vs Turn-2 instructions-only.
  const memState = { initialized: null, sessionId: null, currentModelKey: null, currentModeId: null, availableModes: [], systemPromptAppendApplied: null };
  let memReqId = 1;
  const mp1 = deferred();
  const mem1 = fakeAgent({
    promptText: 'turn 1',
    systemPromptAppend: '[Orion general instructions]\nuse bun\n[/Orion general instructions]\n\n[Durango memory]\nlikes cats\n[/Durango memory]',
    sessionState: memState,
    nextRequestId: () => memReqId++,
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.15' }, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } };
      return baseRespond([mp1])(method);
    },
  });
  void mem1.driver.start();
  await tick(20);
  mp1.resolve({ stopReason: 'end_turn' });
  await tick(20);
  const mp2 = deferred();
  const mem2 = fakeAgent({
    promptText: 'turn 2',
    resumeSessionId: memState.sessionId,
    systemPromptAppend: '[Orion general instructions]\nuse bun\n[/Orion general instructions]',
    sessionState: memState,
    nextRequestId: () => memReqId++,
    respond: (method) => (method === 'session/prompt' ? mp2.promise : {}),
  });
  void mem2.driver.start();
  await tick(20);
  assert.equal(
    mem2.sent.find((m) => m.method === 'session/prompt')?.params?.prompt?.[0]?.text,
    'turn 2',
    'warm Turn 2 with instructions-only stays deduplicated when Turn 1 appended instructions + memory'
  );
  mp2.resolve({ stopReason: 'end_turn' });
  await tick(20);

  // 6. Auto mode fallback to default auto-allows read-only tools instead of prompting.
  const ap = deferred();
  let autoAsked = 0;
  const autoFallback = fakeAgent({
    accessMode: 'auto',
    respond: baseRespond([ap]), // no availableModes -> falls back to default
    onUserInput: () => { autoAsked += 1; },
  });
  void autoFallback.driver.start();
  await tick(20);
  autoFallback.ask(55, 'session/request_permission', {
    toolCall: { toolCallId: 'ro-1', name: 'read_file', kind: 'read' },
    options: [{ optionId: 'a1', kind: 'allow_once', name: 'Allow' }, { optionId: 'r1', kind: 'reject_once', name: 'Deny' }],
  });
  await tick(20);
  assert.equal(autoAsked, 0, 'auto fallback to default auto-allows read-only tools');
  assert.equal(autoFallback.answers.find((m) => m.id === 55)?.result?.outcome?.optionId, 'a1');
  ap.resolve({ stopReason: 'end_turn' });
  await tick(20);

  // 7. Startup orphan sweep ONLY removes Durango-owned temp prefixes, never arbitrary user /tmp sessions.
  const sweepRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sweep-test-')));
  try {
    const fakeCliHome = path.join(sweepRoot, 'cli-home');
    const fakeConvDir = path.join(fakeCliHome, 'conversations');
    fs.mkdirSync(fakeConvDir, { recursive: true });
    const ownedWs = path.join(os.tmpdir(), `durango-agy-oneshot-gone-${Date.now()}`);
    const userWs = path.join(os.tmpdir(), `user-scratch-gone-${Date.now()}`);
    fs.writeFileSync(path.join(fakeConvDir, 'sess-owned.db'), 'x');
    fs.writeFileSync(path.join(fakeConvDir, 'sess-owned.meta'), JSON.stringify({ workspaces: [ownedWs] }));
    fs.writeFileSync(path.join(fakeConvDir, 'sess-user.db'), 'x');
    fs.writeFileSync(path.join(fakeConvDir, 'sess-user.meta'), JSON.stringify({ workspaces: [userWs] }));
    const res = await sweepOrphanAntigravityTempSessions({ cliHome: fakeCliHome });
    assert.deepEqual(res.removed, ['sess-owned'], 'sweeps only Durango-owned temp sessions');
    assert.equal(fs.existsSync(path.join(fakeConvDir, 'sess-user.db')), true, 'preserves user /tmp sessions');
  } finally {
    fs.rmSync(sweepRoot, { recursive: true, force: true });
  }
});

await check('fake: QW1 skips subagent stall kill when user input is pending or on agy 1.5.16+', async () => {
  await withAgyHome(async ({ home, conversation }) => {
    const setupChild = (sessionId, childId) => {
      const brain = (id, ...parts) => path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', ...parts);
      fs.mkdirSync(brain(sessionId, 'subagents'), { recursive: true });
      fs.mkdirSync(brain(childId, 'messages'), { recursive: true });
      fs.writeFileSync(brain(sessionId, 'subagents', `${childId}.json`), JSON.stringify({ conversationId: childId, state: 'SUBAGENT_STATE_ALIVE' }));
      fs.writeFileSync(
        brain(childId, 'messages', 'launch.json'),
        JSON.stringify({ id: 'launch', sender: sessionId, sourceMetadata: { tool: { toolCall: { id: 'sub-1' } } } })
      );
      const child = conversation(childId);
      child.step(0, 3, 15);
      child.step(1, 9); // WAITING
      return { brain, child };
    };

    // Case A: Even on agy 1.5.14, pendingUserInputs.size > 0 prevents false stall kill.
    const sidA = '61111111-2222-4333-8444-555555555555';
    const cidA = '71111111-2222-4333-8444-555555555555';
    const { brain: brainA, child: childA } = setupChild(sidA, cidA);
    const promptA = deferred();
    const respondA = baseRespond([promptA]);
    const agentA = fakeAgent({
      accessMode: 'workspace-write',
      onUserInput: () => {}, // keep approval card pending
      respond: (method, params) => (method === 'session/new' ? { sessionId: sidA } : respondA(method, params)),
    });
    void agentA.driver.start();
    await tick(20);
    agentA.notify({ sessionUpdate: 'tool_call', toolCallId: 'sub-1', name: 'invoke_subagent', kind: 'other', status: 'in_progress', rawInput: { Role: 'Helper', Prompt: 'run' } });
    agentA.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-1', name: 'invoke_subagent', status: 'completed' });
    // User is actively being asked for approval
    agentA.ask('perm-pending', 'session/request_permission', {
      toolCall: { toolCallId: 'cmd-sub', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'ls' } },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    });
    promptA.resolve({ stopReason: 'end_turn' });
    await tick(2600);
    assert.deepEqual(agentA.events.done, [], 'must not stall-kill subagent while user input is pending');
    // Now user approves and child completes with report
    agentA.driver.answerUserInput('perm-pending', { permission: ['Allow once'] });
    childA.step(1, 3);
    fs.mkdirSync(brainA(sidA, 'messages'), { recursive: true });
    fs.writeFileSync(
      brainA(sidA, 'messages', 'reply.json'),
      JSON.stringify({ id: 'reply', sender: cidA, content: 'All done cleanly.' })
    );
    await tick(4500);
    assert.deepEqual(agentA.events.done, [['sub-1', { status: 'done', summary: 'All done cleanly.' }]]);
    assert.doesNotMatch(agentA.events.text, /subagent stopped: it needed an approval/);

    // Case B: On agy 1.5.16+, waiting child is never stall-killed during reconciliation.
    const sidB = '81111111-2222-4333-8444-555555555555';
    const cidB = '91111111-2222-4333-8444-555555555555';
    setupChild(sidB, cidB);
    const promptB = deferred();
    const agentB = fakeAgent({
      accessMode: 'workspace-write',
      childReconcileWindowMs: 120,
      childReconcilePollMs: 30,
      respond: (method) => {
        if (method === 'initialize') return { agentInfo: { name: 'agy', version: '1.5.16' }, agentCapabilities: {} };
        if (method === 'session/new') return { sessionId: sidB };
        if (method === 'session/set_model' || method === 'session/set_mode') return {};
        if (method === 'session/prompt') return promptB.promise;
        return {};
      },
    });
    void agentB.driver.start();
    await tick(20);
    agentB.notify({ sessionUpdate: 'tool_call', toolCallId: 'sub-1', name: 'invoke_subagent', kind: 'other', status: 'in_progress', rawInput: { Role: 'Helper', Prompt: 'run' } });
    promptB.resolve({ stopReason: 'end_turn' });
    await tick(220);
    assert.equal(agentB.events.turnEnds.length, 1);
    assert.deepEqual(agentB.events.done, [['sub-1', { status: 'done' }]], '1.5.16+ reconciliation does not falsely mark unresolved clean-turn subagent as error');
    assert.doesNotMatch(agentB.events.notice ?? '', /subagent stopped: it needed an approval/, '1.5.16+ must never inject false stall notice');
  });
});

await check('fake: QW4 multi-block tool_call_update.content, QW5 usage_update context stats, QW9 skipped/failed plan steps, QW7 driver.closeSession', async () => {
  const prompt = deferred();
  const agent = fakeAgent({
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { name: 'agy', version: '1.5.19' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-19' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/close') return { error: { code: -32601, message: 'Method not found' } };
      if (method === 'session/prompt') return prompt.promise;
      return {};
    },
  });
  void agent.driver.start();
  await tick(20);

  // QW4: multi-block content array + diff block preserved without overwriting earlier blocks
  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'multi-1',
    name: 'call_mcp_tool',
    kind: 'edit',
    status: 'in_progress',
  });
  agent.notify({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'multi-1',
    status: 'completed',
    content: [
      { type: 'content', content: { type: 'text', text: 'Block 1: header' } },
      { type: 'diff', path: path.join(fakeWorkspace, 'out.txt'), oldText: 'old\n', newText: 'new1\nnew2\n' },
      { type: 'content', content: { type: 'text', text: 'Block 2: details' } },
      { type: 'content', content: { type: 'resource', resource: { text: 'Block 3: resource' } } },
    ],
  });
  const multiAct = agent.events.activities.get('multi-1');
  assert.equal(multiAct?.output, 'Block 1: header\nBlock 2: details\nBlock 3: resource');
  assert.equal(multiAct?.diff?.additions, 2);
  assert.equal(multiAct?.diff?.deletions, 1);

  // QW9 bonus: preserve skipped and failed plan step statuses
  agent.notify({
    sessionUpdate: 'plan',
    entries: [
      { content: 'Read code', status: 'completed' },
      { content: 'Optional lint', status: 'skipped' },
      { content: 'Deploy step', status: 'failed' },
      { content: 'Cleanup', status: 'pending' },
    ],
  });
  const planAct = agent.events.activities.get('plan');
  assert.deepEqual(
    planAct?.plan?.map((e) => e.status),
    ['completed', 'skipped', 'failed', 'pending']
  );
  assert.equal(planAct?.status, 'running');

  agent.notify({
    sessionUpdate: 'plan',
    entries: [
      { content: 'Read code', status: 'completed' },
      { content: 'Optional lint', status: 'skipped' },
    ],
  });
  assert.equal(agent.events.activities.get('plan')?.status, 'done');

  // QW5: usage_update feeds contextTokens + contextWindow into onTurnEnd and stats
  agent.notify({ sessionUpdate: 'usage_update', used: 42000, size: 1000000 });
  prompt.resolve({
    stopReason: 'end_turn',
    usage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 300, thoughtTokens: 50, totalTokens: 1550 },
  });
  await tick(30);
  assert.equal(agent.events.turnEnds.length, 1);
  assert.equal(agent.events.turnEnds[0].contextTokens, 42000);
  assert.equal(agent.events.turnEnds[0].contextWindow, 1000000);
  assert.deepEqual(antigravityStatsFromPromptResult(agent.events.turnEnds[0]), {
    inputTokens: 1000,
    outputTokens: 200,
    cachedReadTokens: 300,
    reasoningTokens: 50,
    totalTokens: 1550,
    contextTokens: 42000,
    contextWindow: 1000000,
  });

  // QW7: driver.closeSession sends session/close once (idempotent) and tolerates method-not-found
  assert.equal(await agent.driver.closeSession(), false);
  assert.equal(await agent.driver.closeSession(), false);
  assert.equal(agent.sent.filter((m) => m.method === 'session/close').length, 1);
  assert.deepEqual(agent.sent.find((m) => m.method === 'session/close')?.params, { sessionId: 'sess-19' });
});

await check('fake: QW11 strict -32002 session-not-found fallback on agy 1.5.15+ vs error surfacing', async () => {
  // 1. 1.5.15+: -32002 on session/resume falls back cleanly to session/new
  const p1 = deferred();
  const missing = fakeAgent({
    resumeSessionId: 'gone-session',
    respond: (method) => {
      if (method === 'initialize') {
        return { agentInfo: { version: '1.5.15' }, agentCapabilities: { sessionCapabilities: { resume: {} } } };
      }
      if (method === 'session/resume') return { error: { code: -32002, message: 'Session not found' } };
      if (method === 'session/new') return { sessionId: 'fresh-1' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return p1.promise;
      return {};
    },
  });
  void missing.driver.start();
  await tick(20);
  assert.equal(missing.events.resumeFallbacks, 1);
  assert.ok(missing.sent.some((m) => m.method === 'session/new'), 'falls back to session/new on -32002');
  assert.ok(!missing.sent.some((m) => m.method === 'session/load'), 'skips redundant session/load when resume already reported -32002');
  p1.resolve({ stopReason: 'end_turn' });
  await tick(20);

  // 2. 1.5.15+: -32601 on session/resume tries session/load; -32002 on session/load falls back to session/new
  const p2 = deferred();
  const methodMissing = fakeAgent({
    resumeSessionId: 'gone-session-2',
    respond: (method) => {
      if (method === 'initialize') {
        return { agentInfo: { version: '1.5.15' }, agentCapabilities: { sessionCapabilities: { resume: {} } } };
      }
      if (method === 'session/resume') return { error: { code: -32601, message: 'Method not found' } };
      if (method === 'session/load') return { error: { code: -32002, message: 'Session not found' } };
      if (method === 'session/new') return { sessionId: 'fresh-2' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return p2.promise;
      return {};
    },
  });
  void methodMissing.driver.start();
  await tick(20);
  assert.ok(methodMissing.sent.some((m) => m.method === 'session/load'), 'falls through to session/load on -32601');
  assert.equal(methodMissing.events.resumeFallbacks, 1);
  p2.resolve({ stopReason: 'end_turn' });
  await tick(20);

  // 3. 1.5.15+: unexpected error (-32603) on session/load surfaces fatal error instead of silently wiping history
  const transient = fakeAgent({
    resumeSessionId: 'real-session',
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.15' }, agentCapabilities: {} };
      if (method === 'session/load') return { error: { code: -32603, message: 'database is locked' } };
      return {};
    },
  });
  void transient.driver.start();
  await tick(20);
  assert.match(transient.events.fatal ?? '', /database is locked/);
  assert.equal(transient.events.resumeFallbacks, 0);
  assert.ok(!transient.sent.some((m) => m.method === 'session/new'), 'must not wipe history on transient load error');

  // 4. < 1.5.15: preserves backward-compatible fallback on generic session/load error
  const p4 = deferred();
  const legacy = fakeAgent({
    resumeSessionId: 'old-session',
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.14' }, agentCapabilities: {} };
      if (method === 'session/load') return { error: { code: -32603, message: 'not found' } };
      if (method === 'session/new') return { sessionId: 'legacy-fresh' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return p4.promise;
      return {};
    },
  });
  void legacy.driver.start();
  await tick(20);
  assert.equal(legacy.events.resumeFallbacks, 1);
  assert.ok(legacy.sent.some((m) => m.method === 'session/new'));
  p4.resolve({ stopReason: 'end_turn' });
  await tick(20);
});

await check('fake: QW12 native accept-edits & plan modes and session_info_update titles', async () => {
  const allModes = { availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'auto' }, { id: 'plan' }] };

  // workspace-write selects accept-edits when advertised
  const pWs = deferred();
  const ws = fakeAgent({
    accessMode: 'workspace-write',
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.19' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-ws', modes: allModes };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return pWs.promise;
      return {};
    },
  });
  void ws.driver.start();
  await tick(20);
  assert.equal(ws.sent.find((m) => m.method === 'session/set_mode')?.params?.modeId, 'accept-edits');
  ws.notify({ sessionUpdate: 'session_info_update', title: 'Fix ACP Modes And Titles' });
  assert.deepEqual(ws.events.sessionTitles, ['Fix ACP Modes And Titles']);
  pWs.resolve({ stopReason: 'end_turn' });
  await tick(20);

  // read-only selects plan when advertised
  const pRo = deferred();
  const ro = fakeAgent({
    accessMode: 'read-only',
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.19' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-ro', modes: allModes };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return pRo.promise;
      return {};
    },
  });
  void ro.driver.start();
  await tick(20);
  assert.equal(ro.sent.find((m) => m.method === 'session/set_mode')?.params?.modeId, 'plan');
  pRo.resolve({ stopReason: 'end_turn' });
  await tick(20);

  // falls back to default when accept-edits is rejected by server
  const pFb = deferred();
  const fb = fakeAgent({
    accessMode: 'workspace-write',
    respond: (method, params) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.19' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-fb', modes: allModes };
      if (method === 'session/set_mode' && params?.modeId === 'accept-edits') {
        return { error: { code: -32602, message: 'unsupported mode' } };
      }
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return pFb.promise;
      return {};
    },
  });
  void fb.driver.start();
  await tick(20);
  assert.deepEqual(
    fb.sent.filter((m) => m.method === 'session/set_mode').map((m) => m.params?.modeId),
    ['accept-edits', 'default']
  );
  pFb.resolve({ stopReason: 'end_turn' });
  await tick(20);
});

await check('fake: BB3 version-gates post-prompt SQLite settle loop on agy 1.5.15+ while keeping error inspection & subagent reconciliation', async () => {
  await withAgyHome(async ({ home, conversation }) => {
    const sessionId = 'a1111111-2222-4333-8444-555555555555';
    const childId = 'b1111111-2222-4333-8444-555555555555';
    const brain = (id, ...parts) => path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', ...parts);
    fs.mkdirSync(brain(sessionId, 'subagents'), { recursive: true });
    fs.mkdirSync(brain(sessionId, 'messages'), { recursive: true });
    fs.mkdirSync(brain(childId, 'messages'), { recursive: true });
    fs.writeFileSync(brain(sessionId, 'subagents', `${childId}.json`), JSON.stringify({ conversationId: childId, state: 'SUBAGENT_STATE_ALIVE' }));
    fs.writeFileSync(
      brain(childId, 'messages', 'launch.json'),
      JSON.stringify({ id: 'launch', sender: sessionId, sourceMetadata: { tool: { toolCall: { id: 'sub-bb3' } } } })
    );
    fs.writeFileSync(
      brain(sessionId, 'messages', 'done.json'),
      JSON.stringify({ id: 'done', sender: childId, content: 'Subagent finished natively.' })
    );
    const session = conversation(sessionId);
    const prompt = deferred();
    const agent = fakeAgent({
      promptText: '/goal finish work',
      respond: (method) => {
        if (method === 'initialize') return { agentInfo: { version: '1.5.19' }, agentCapabilities: {} };
        if (method === 'session/new') return { sessionId };
        if (method === 'session/set_model' || method === 'session/set_mode') return {};
        if (method === 'session/prompt') return prompt.promise;
        return {};
      },
    });
    void agent.driver.start();
    await tick(20);
    agent.notify({ sessionUpdate: 'tool_call', toolCallId: 'sub-bb3', name: 'invoke_subagent', kind: 'other', status: 'in_progress', rawInput: { Role: 'Worker', Prompt: 'work' } });
    // Even with a stale RUNNING DB row and /goal prompt, 1.5.15+ finishes immediately on prompt resolution
    session.step(1, 2);
    agent.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Goal done.\n<!-- GOAL_COMPLETE -->' } });
    prompt.resolve({ stopReason: 'end_turn' });
    await tick(80);
    assert.equal(agent.events.turnEnds.length, 1, '1.5.15+ ends turn immediately without 3s+ SQLite settle loop');
    assert.equal(agent.events.text, 'Goal done.');
    assert.deepEqual(agent.events.done, [['sub-bb3', { status: 'done', summary: 'Subagent finished natively.' }]], 'reconciles completed subagent cleanly');
  });
});

await check('fake: Astra review regressions (strict codes, shutdown tracking, early close, delayed/approval subagents, accept-edits cwd boundary, EPIPE/timeout probe, content>rawOutput)', async () => {
  // 1. Strict numeric -32002 / -32601 on >= 1.5.15 (do not match substrings on other numeric codes).
  const fakeResumeSubstr = fakeAgent({
    resumeSessionId: 'real-sess-1',
    respond: (method) => {
      if (method === 'initialize') {
        return { agentInfo: { version: '1.5.19' }, agentCapabilities: { sessionCapabilities: { resume: {} } } };
      }
      if (method === 'session/resume') return { error: { code: -32603, message: 'session not found in temp cache' } };
      return {};
    },
  });
  void fakeResumeSubstr.driver.start();
  await tick(20);
  assert.match(fakeResumeSubstr.events.fatal ?? '', /session not found in temp cache/);
  assert.equal(fakeResumeSubstr.events.resumeFallbacks, 0);
  assert.ok(!fakeResumeSubstr.sent.some((m) => m.method === 'session/new'), 'must not wipe history when numeric code is -32603');
  assert.ok(!fakeResumeSubstr.sent.some((m) => m.method === 'session/load'), 'must not fall through to load when numeric code is -32603');

  const fakeMethodSubstr = fakeAgent({
    resumeSessionId: 'real-sess-2',
    respond: (method) => {
      if (method === 'initialize') {
        return { agentInfo: { version: '1.5.19' }, agentCapabilities: { sessionCapabilities: { resume: {} } } };
      }
      if (method === 'session/resume') return { error: { code: -32603, message: 'method not supported right now' } };
      return {};
    },
  });
  void fakeMethodSubstr.driver.start();
  await tick(20);
  assert.match(fakeMethodSubstr.events.fatal ?? '', /method not supported right now/);
  assert.ok(!fakeMethodSubstr.sent.some((m) => m.method === 'session/load'), 'only numeric -32601 falls through to session/load on >= 1.5.15');

  // 2. Session manager tracks full close-and-reap promise across concurrent shutdown() and quit barrier.
  const trackedShutdowns = [];
  let reapFinished = false;
  let releaseCloseReply = null;
  const delayedChild = new EventEmitter();
  delayedChild.stdout = new EventEmitter();
  delayedChild.stderr = new EventEmitter();
  delayedChild.stdin = new EventEmitter();
  delayedChild.stdin.write = (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'session/close') {
      releaseCloseReply = () => {
        delayedChild.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
      };
    }
    return true;
  };
  delayedChild.exitCode = null;
  delayedChild.signalCode = null;
  delayedChild.killed = false;
  const trackedMgr = createAntigravitySessionManager({
    spawnProcess: () => delayedChild,
    terminateProcess: async (child) => {
      await tick(25);
      child.killed = true;
      reapFinished = true;
      child.emit('close', 0, null);
    },
    trackShutdown: (p) => {
      trackedShutdowns.push(p);
      return p;
    },
    sessionCloseTimeoutMs: 500,
  });
  const trackedLease = await trackedMgr.acquire({
    threadId: 't-barrier',
    cwd: fakeWorkspace,
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp', '--process-per-session'],
  });
  trackedLease.entry.initialized = { agentVersion: '1.5.19', agentCapabilities: {} };
  trackedLease.entry.sessionId = 'sess-barrier';
  await trackedLease.release({ keepAlive: true });
  // Start disposeThread (blocks on session/close reply), then concurrently call shutdown().
  const disposeP = trackedMgr.disposeThread('t-barrier');
  await tick(10);
  let shutdownResolvedEarly = false;
  const shutdownP = trackedMgr.shutdown().then(() => {
    shutdownResolvedEarly = !reapFinished;
  });
  await tick(10);
  assert.equal(reapFinished, false, 'still waiting on session/close + terminateProcess');
  assert.ok(trackedShutdowns.length >= 1, 'destroy promise registered with quit barrier tracker');
  releaseCloseReply();
  await Promise.all([disposeP, shutdownP, ...trackedShutdowns]);
  assert.equal(reapFinished, true, 'child was reaped');
  assert.equal(shutdownResolvedEarly, false, 'concurrent shutdown() waited for in-flight destroyEntry to finish reaping');

  // 3. Early set_model failure captures activeSessionId so closeSession() succeeds; cancel() sends session/cancel + session/close.
  let earlyCloseSent = false;
  let earlyFatalPromise = null;
  const earlyFail = fakeAgent({
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.19' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-early-fail' };
      if (method === 'session/set_model' || method === 'session/set_config_option') {
        return { error: { code: -32602, message: 'rejected model' } };
      }
      if (method === 'session/close') {
        earlyCloseSent = true;
        return {};
      }
      return {};
    },
  });
  // Simulate main.js finalizeRun calling closeSession() on fatal.
  await earlyFail.driver.start();
  await tick(20);
  assert.match(earlyFail.events.fatal ?? '', /rejected model/);
  earlyFatalPromise = earlyFail.driver.closeSession();
  assert.equal(await earlyFatalPromise, true, 'closeSession succeeds after early set_model failure');
  assert.equal(earlyCloseSent, true);

  const pCancel = deferred();
  const stopAgent = fakeAgent({
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.19' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-stop' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/close') return {};
      if (method === 'session/prompt') return pCancel.promise;
      return {};
    },
  });
  void stopAgent.driver.start();
  await tick(20);
  const stopP = stopAgent.driver.cancel();
  await tick(20);
  pCancel.resolve({ stopReason: 'cancelled' });
  assert.equal(await stopP, true);
  const stopMethods = stopAgent.sent.map((m) => m.method);
  assert.ok(stopMethods.includes('session/cancel'), 'cancel sends session/cancel');
  assert.ok(stopMethods.includes('session/close'), 'cancel sends bounded session/close before disposing');
  assert.ok(stopMethods.indexOf('session/cancel') < stopMethods.indexOf('session/close'));

  // 4. Delayed subagent report & pending approval on >= 1.5.15 reconcile to done (never falsely failed).
  await withAgyHome(async ({ home, conversation }) => {
    const sid = 'c1111111-2222-4333-8444-555555555555';
    const cid = 'd1111111-2222-4333-8444-555555555555';
    const brain = (id, ...parts) => path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', ...parts);
    fs.mkdirSync(brain(sid, 'subagents'), { recursive: true });
    fs.mkdirSync(brain(sid, 'messages'), { recursive: true });
    fs.mkdirSync(brain(cid, 'messages'), { recursive: true });
    fs.writeFileSync(brain(sid, 'subagents', `${cid}.json`), JSON.stringify({ conversationId: cid, state: 'SUBAGENT_STATE_ALIVE' }));
    fs.writeFileSync(
      brain(cid, 'messages', 'launch.json'),
      JSON.stringify({ id: 'launch', sender: sid, sourceMetadata: { tool: { toolCall: { id: 'sub-delay' } } } })
    );
    const childDb = conversation(cid);
    childDb.step(0, 3, 15);
    childDb.step(1, 9); // WAITING for approval
    const pDelay = deferred();
    const agentDelay = fakeAgent({
      accessMode: 'workspace-write',
      childReconcileWindowMs: 1200,
      childReconcilePollMs: 40,
      onUserInput: () => {},
      respond: (method) => {
        if (method === 'initialize') return { agentInfo: { version: '1.5.16' }, agentCapabilities: {} };
        if (method === 'session/new') return { sessionId: sid };
        if (method === 'session/set_model' || method === 'session/set_mode') return {};
        if (method === 'session/prompt') return pDelay.promise;
        return {};
      },
    });
    void agentDelay.driver.start();
    await tick(20);
    agentDelay.notify({ sessionUpdate: 'tool_call', toolCallId: 'sub-delay', name: 'invoke_subagent', kind: 'other', status: 'in_progress', rawInput: { Role: 'Checker', Prompt: 'check' } });
    agentDelay.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-delay', name: 'invoke_subagent', status: 'completed' });
    // Subagent asks for approval while turn ends
    agentDelay.ask('sub-perm-16', 'session/request_permission', {
      toolCall: { toolCallId: 'sub-cmd-16', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'npm test' } },
      options: [
        { optionId: 'allow_1', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny_1', name: 'Deny', kind: 'reject_once' },
      ],
    });
    pDelay.resolve({ stopReason: 'end_turn' });
    await tick(120);
    assert.equal(agentDelay.events.turnEnds.length, 0, 'reconciliation waits while subagent approval is pending');
    // Answer approval, then deliver delayed report 100ms later
    assert.equal(agentDelay.driver.answerUserInput('sub-perm-16', { permission: ['Allow once'] }), true);
    assert.equal(agentDelay.answers.find((a) => a.id === 'sub-perm-16')?.result?.outcome?.optionId, 'allow_1');
    await tick(100);
    childDb.step(1, 3);
    fs.writeFileSync(
      brain(sid, 'messages', 'report.json'),
      JSON.stringify({ id: 'report', sender: cid, content: 'Verified after approval.' })
    );
    await tick(200);
    assert.equal(agentDelay.events.turnEnds.length, 1);
    assert.deepEqual(agentDelay.events.done, [['sub-delay', { status: 'done', summary: 'Verified after approval.' }]]);
  });

  // 5. Native accept-edits is NOT enabled for workspace-write when --add-dir points outside canonical cwd.
  const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-outside-')));
  try {
    assert.deepEqual(
      antigravityExtraDirsFromArgs(['agy', 'acp', '--process-per-session', '--add-dir', outsideDir, '--add-dir=/tmp/other']),
      [outsideDir, '/tmp/other']
    );
    const pOut = deferred();
    const wsOutside = fakeAgent({
      accessMode: 'workspace-write',
      extraWorkspaceDirs: [outsideDir],
      respond: (method) => {
        if (method === 'initialize') return { agentInfo: { version: '1.5.19' }, agentCapabilities: {} };
        if (method === 'session/new') return { sessionId: 'sess-out', modes: { availableModes: [{ id: 'default' }, { id: 'accept-edits' }] } };
        if (method === 'session/set_model' || method === 'session/set_mode') return {};
        if (method === 'session/prompt') return pOut.promise;
        return {};
      },
    });
    void wsOutside.driver.start();
    await tick(20);
    assert.equal(
      wsOutside.sent.find((m) => m.method === 'session/set_mode')?.params?.modeId,
      'default',
      'falls back to default when --add-dir widens outside Durango canonical cwd'
    );
    pOut.resolve({ stopReason: 'end_turn' });
    await tick(20);
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }

  // 6a. closeAntigravitySession handles async stdin EPIPE without throwing uncaught exception.
  const epipeChild = new EventEmitter();
  epipeChild.stdout = new EventEmitter();
  epipeChild.stdin = new EventEmitter();
  epipeChild.stdin.write = () => {
    queueMicrotask(() => epipeChild.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
    return false;
  };
  epipeChild.exitCode = null;
  epipeChild.signalCode = null;
  epipeChild.killed = false;
  const epipeRes = await closeAntigravitySession({ child: epipeChild, sessionId: 'sess-epipe', requestId: 1, timeoutMs: 500 });
  assert.equal(epipeRes, false, 'EPIPE settles closeAntigravitySession cleanly as false');

  // 6b. Timed-out model probe still sends bounded session/close if sessionId was obtained and child is alive.
  let timedOutProbeSawClose = false;
  const timedOutModels = await probeAntigravityModelsOverAcp({
    timeoutMs: 120,
    spawnProcess: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stderr.resume = () => {};
      child.exitCode = null;
      child.signalCode = null;
      child.killed = false;
      child.stdin = new EventEmitter();
      child.stdin.write = (line) => {
        const msg = JSON.parse(line);
        queueMicrotask(() => {
          if (msg.method === 'initialize') {
            child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentInfo: { version: '1.5.19' } } })}\n`);
          } else if (msg.method === 'session/new') {
            child.stdout.emit('data', `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'probe-timeout-sess',
                configOptions: [{
                  id: 'model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'm1',
                  options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }],
                }],
              },
            })}\n`);
          } else if (msg.method === 'session/set_config_option') {
            // Hang until probe timeout fires!
          } else if (msg.method === 'session/close') {
            timedOutProbeSawClose = msg.params?.sessionId === 'probe-timeout-sess';
            child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
          }
        });
        return true;
      };
      return child;
    },
    terminateProcess: async (c) => {
      c.killed = true;
      c.emit('close', 0, null);
    },
    removeSessionFiles: async () => {},
  });
  assert.deepEqual(timedOutModels, []);
  assert.equal(timedOutProbeSawClose, true, 'timed-out probe still sends session/close before terminating live child');

  // 8. Prefer joined multi-block content over rawOutput text while still extracting exitCode.
  const pContent = deferred();
  const contentAgent = fakeAgent({
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.19' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-content' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return pContent.promise;
      return {};
    },
  });
  void contentAgent.driver.start();
  await tick(20);
  contentAgent.notify({ sessionUpdate: 'tool_call', toolCallId: 'c-both', name: 'run_command', kind: 'execute', status: 'in_progress' });
  contentAgent.notify({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'c-both',
    status: 'completed',
    content: [
      { type: 'content', content: { type: 'text', text: 'Part A' } },
      { type: 'content', content: { type: 'text', text: 'Part B' } },
    ],
    rawOutput: { output: 'raw fallback text', exit_code: 2 },
  });
  const bothAct = contentAgent.events.activities.get('c-both');
  assert.equal(bothAct?.output, 'Part A\nPart B', 'joined display content takes precedence over rawOutput text');
  assert.equal(bothAct?.exitCode, 2, 'structured exit_code metadata is still extracted from rawOutput');
  assert.equal(bothAct?.status, 'error', 'non-zero exit_code still marks activity error');
  pContent.resolve({ stopReason: 'end_turn' });
  await tick(20);
});

// Drives one real turn and records what the driver reported.
const runTurn = ({ cwd, accessMode, promptText, resumeSessionId = null, answer = null, steerAfterMs = null, steerText = '' }) =>
  new Promise((resolve) => {
    const [command, ...args] = commandForModel(
      { providerId: 'antigravity', slug: 'gemini-3.8-flash-low' },
      { prompt: promptText, projectPath: cwd, accessMode }
    );
    const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const seen = { text: '', activities: new Map(), sessionId: null, fatal: null, result: null, resumeFallback: false, questions: [], spawned: [], done: [], steered: null, turnEnds: 0 };
    const done = () => {
      try {
        child.kill();
      } catch {}
      resolve(seen);
    };
    const timer = setTimeout(() => {
      seen.fatal = seen.fatal ?? 'timeout';
      done();
    }, 180000);
    const driver = createAntigravityAcpDriver({
      child,
      cwd,
      model: { providerId: 'antigravity', slug: 'gemini-3.8-flash-low' },
      promptText,
      resumeSessionId,
      accessMode,
      threadId: 'test-thread',
      callbacks: {
        onSessionId: (id) => {
          seen.sessionId = id;
          if (steerAfterMs !== null) {
            setTimeout(async () => {
              seen.steered = await driver.steer(steerText);
            }, steerAfterMs);
          }
        },
        ...(answer
          ? {
              onUserInput: () => {
                for (const request of driver.getUserInputs()) {
                  seen.questions.push(request);
                  driver.answerUserInput(request.requestId, answer(request));
                }
              },
            }
          : {}),
        onSubagentSpawn: (meta) => seen.spawned.push(meta),
        onSubagentDone: (id, info) => seen.done.push([id, info]),
        onReasoning: () => {},
        onText: (text) => {
          seen.text += text;
        },
        onActivity: (activity) => seen.activities.set(activity.key, activity),
        onResumeFallback: () => {
          seen.resumeFallback = true;
        },
        onTurnEnd: (result) => {
          seen.turnEnds += 1;
          seen.result = result;
          clearTimeout(timer);
          done();
        },
        onFatal: (message) => {
          seen.fatal = message;
          clearTimeout(timer);
          done();
        },
      },
    });
    let buffer = '';
    child.stdout.on('data', (data) => {
      buffer += data.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          driver.handleMessage(JSON.parse(line));
        } catch {}
      }
    });
    child.stderr.resume();
    driver.start();
  });

await check('fake: driver captures _meta.antigravity.tier and auth capabilities', async () => {
  clearCachedAntigravityAcpInfo();
  const observedTiers = [];
  const child = {
    stdin: {
      write: (line) => {
        const msg = JSON.parse(line);
        queueMicrotask(() => {
          if (msg.method === 'initialize') {
            driver.handleMessage({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                agentInfo: { version: '1.5.19' },
                agentCapabilities: { auth: { logout: {} } },
                authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
              },
            });
          } else if (msg.method === 'session/new') {
            driver.handleMessage({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'tier-session-1',
                _meta: {
                  antigravity: {
                    tier: {
                      name: 'Google AI Pro',
                      id: 'g1-pro-tier',
                      upgradeUri: 'https://one.google.com/ai',
                    },
                  },
                },
              },
            });
          } else if (msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
            driver.handleMessage({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'session/prompt') {
            driver.handleMessage({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          }
        });
        return true;
      },
    },
  };
  let driver;
  await new Promise((resolve, reject) => {
    driver = createAntigravityAcpDriver({
      child,
      cwd: '/tmp',
      model: { providerId: 'antigravity', slug: 'gemini-4-neon' },
      promptText: 'hi',
      accessMode: 'full-access',
      callbacks: {
        onSessionId: () => {},
        onReasoning: () => {},
        onActivity: () => {},
        onText: () => {},
        onPlanTier: (tier) => observedTiers.push(tier),
        onTurnEnd: () => resolve(),
        onFatal: (message) => reject(new Error(message)),
      },
    });
    void driver.start();
  });
  assert.deepEqual(observedTiers, [
    { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: 'https://one.google.com/ai' },
  ]);
  const cached = getCachedAntigravityAcpInfo();
  assert.deepEqual(cached.planTier, {
    name: 'Google AI Pro',
    id: 'g1-pro-tier',
    upgradeUri: 'https://one.google.com/ai',
  });
  assert.equal(cached.supportsLogout, true);
  clearCachedAntigravityAcpInfo();
});

await check('session manager: disposeAll retires busy turns cleanly and terminateBusy notifies onClose once', async () => {
  const spawned = [];
  const terminated = [];
  const makeChild = () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { write: () => true };
    spawned.push(child);
    return child;
  };
  const manager = createAntigravitySessionManager({
    spawnProcess: () => makeChild(),
    terminateProcess: async (child) => {
      terminated.push(child);
      child.killed = true;
      child.signalCode = 'SIGTERM';
      // Even if the child also emits close during teardown, onClose must only fire once.
      child.emit('close', null, 'SIGTERM');
    },
    idleTimeoutMs: 60_000,
  });

  // 1) Default disposeAll(): idle session destroyed immediately; busy session
  //    stays alive until turn releases, then destroys instead of keeping warm.
  const idleLease = await manager.acquire({ threadId: 't-idle', cwd: '/tmp', accessMode: 'full-access', commandArgs: ['agy', 'acp'] });
  idleLease.entry.initialized = { agentVersion: '1.5.19', agentCapabilities: {} };
  idleLease.entry.sessionId = 's-idle';
  await idleLease.release({ keepAlive: true });

  const busyLease = await manager.acquire({ threadId: 't-busy', cwd: '/tmp', accessMode: 'full-access', commandArgs: ['agy', 'acp'] });
  busyLease.entry.initialized = { agentVersion: '1.5.19', agentCapabilities: {} };
  busyLease.entry.sessionId = 's-busy';
  let busyCloseCount = 0;
  busyLease.attachHandlers({
    onClose: () => {
      busyCloseCount += 1;
    },
  });

  await manager.disposeAll();
  assert.equal(terminated.length, 1, 'idle session should be destroyed immediately');
  assert.equal(terminated[0], spawned[0]);
  assert.equal(busyCloseCount, 0, 'busy turn must not be aborted by non-terminating disposeAll');
  assert.equal(manager.snapshot().count, 0, 'retired busy session must not be reused by new turns');

  await busyLease.release({ keepAlive: true });
  assert.equal(terminated.length, 2, 'retired busy session must be destroyed on release even with keepAlive: true');
  assert.equal(terminated[1], spawned[1]);

  // 2) Explicit logout (terminateBusy: true): busy session is terminated
  //    immediately and its onClose fires cleanly once so active turns never hang.
  const logoutLease = await manager.acquire({ threadId: 't-logout', cwd: '/tmp', accessMode: 'full-access', commandArgs: ['agy', 'acp'] });
  let logoutCloseCalls = [];
  logoutLease.attachHandlers({
    onClose: (code, signal) => {
      logoutCloseCalls.push({ code, signal });
    },
  });

  await manager.disposeAll({ terminateBusy: true });
  assert.equal(terminated.length, 3);
  assert.equal(logoutCloseCalls.length, 1, 'terminateBusy must invoke onClose exactly once');
  await manager.shutdown();
});

await check('plan normalization: Claude aliases/delete/subject-only & Codex rollout explicit statuses + Tasks title', async () => {
  const { codexPlanActivity, normalizePlanStepStatus } = await import('../src/main/stream-adapters.js');
  const { claudeTaskPlanActivity, processClaudeTaskMessage } = await import('../src/main/claude-driver.js');

  assert.equal(normalizePlanStepStatus('done'), 'completed');
  assert.equal(normalizePlanStepStatus('error'), 'failed');
  assert.equal(normalizePlanStepStatus('inProgress'), 'in_progress');
  assert.equal(normalizePlanStepStatus('skipped'), 'skipped');

  // Codex boolean-only list still infers in_progress on the first unfinished step.
  const boolPlan = codexPlanActivity([
    { text: 'Step 1', completed: true },
    { text: 'Step 2', completed: false },
    { text: 'Step 3', completed: false },
  ]);
  assert.deepEqual(
    boolPlan.plan.map((e) => e.status),
    ['completed', 'in_progress', 'pending'],
    'boolean-only codex plan promotes first unfinished step to in_progress'
  );
  assert.equal(boolPlan.title, 'Tasks (1/3) - Step 2');

  // Codex explicit statuses (e.g. failed + pending) must NOT promote pending to in_progress.
  const explicitPlan = codexPlanActivity([
    { step: 'Build', status: 'completed' },
    { step: 'Test', status: 'failed' },
    { step: 'Release', status: 'pending' },
  ]);
  assert.deepEqual(
    explicitPlan.plan.map((e) => e.status),
    ['completed', 'failed', 'pending'],
    'explicit codex statuses are preserved without promoting pending to in_progress'
  );
  assert.equal(explicitPlan.title, 'Tasks (1/3 · 1 failed)');
  assert.equal(explicitPlan.status, 'running');

  // Claude TodoWrite & TaskUpdate alias normalization, deletion, and subject-only preservation.
  const session = {
    tasks: new Map(),
    taskToolUseIds: new Set(),
    pendingTaskToolUses: new Map(),
  };
  processClaudeTaskMessage(session, {
    message: {
      content: [
        {
          type: 'tool_use',
          id: 'tw1',
          name: 'TodoWrite',
          input: {
            todos: [
              { content: 'A', status: 'done' },
              { content: 'B', status: 'skipped' },
              { content: 'C', status: 'error' },
            ],
          },
        },
      ],
    },
  });
  assert.deepEqual(
    claudeTaskPlanActivity(session).plan,
    [
      { content: 'A', status: 'completed' },
      { content: 'B', status: 'skipped' },
      { content: 'C', status: 'failed' },
    ],
    'Claude TodoWrite normalizes done/skipped/error aliases'
  );

  // TaskCreate -> TaskUpdate (subject-only preserves status) -> TaskUpdate (alias) -> TaskUpdate (deleted).
  session.tasks.clear();
  processClaudeTaskMessage(session, {
    message: { content: [{ type: 'tool_use', id: 'tc1', name: 'TaskCreate', input: { subject: 'Initial' } }] },
  });
  processClaudeTaskMessage(session, {
    tool_use_result: { task: { id: '42' } },
    message: { content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'Task #42 created' }] },
  });
  processClaudeTaskMessage(session, {
    message: { content: [{ type: 'tool_use', id: 'tu1', name: 'TaskUpdate', input: { taskId: '42', status: 'done' } }] },
  });
  processClaudeTaskMessage(session, {
    message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] },
  });
  assert.equal(session.tasks.get('42')?.status, 'completed', 'TaskUpdate normalizes done -> completed');

  // Subject-only update must keep existing status ('completed').
  processClaudeTaskMessage(session, {
    message: { content: [{ type: 'tool_use', id: 'tu2', name: 'TaskUpdate', input: { taskId: '42', subject: 'Renamed' } }] },
  });
  processClaudeTaskMessage(session, {
    message: { content: [{ type: 'tool_result', tool_use_id: 'tu2', content: 'ok' }] },
  });
  assert.deepEqual(session.tasks.get('42'), { subject: 'Renamed', status: 'completed' });

  // Deletion via cancelled still deletes the task.
  processClaudeTaskMessage(session, {
    message: { content: [{ type: 'tool_use', id: 'tu3', name: 'TaskUpdate', input: { taskId: '42', status: 'cancelled' } }] },
  });
  processClaudeTaskMessage(session, {
    message: { content: [{ type: 'tool_result', tool_use_id: 'tu3', content: 'ok' }] },
  });
  assert.equal(session.tasks.has('42'), false, 'TaskUpdate cancelled still deletes task');
});

await check('Antigravity layered options resolve global + project + thread overrides and validate strictly', () => {
  // Agent resolution: thread -> project -> global -> none; explicit "" clears inherited agent.
  const fromGlobal = resolveAntigravityLayeredOptions({
    globalOptions: { antigravityAgent: 'global-agent', antigravityAdditionalDirectories: ['/shared/a', '/shared/b/'] },
  });
  assert.equal(fromGlobal.ok, true);
  assert.equal(fromGlobal.normalized.antigravityAgent, 'global-agent');
  assert.deepEqual(fromGlobal.normalized.antigravityAdditionalDirectories, ['/shared/a', '/shared/b']);

  const fromProject = resolveAntigravityLayeredOptions({
    globalOptions: { antigravityAgent: 'global-agent', antigravityAdditionalDirectories: ['/shared/a'] },
    projectOverrides: { agent: 'project-agent', additionalDirectories: ['/proj/x', '/shared/a/'] },
  });
  assert.equal(fromProject.ok, true);
  assert.equal(fromProject.normalized.antigravityAgent, 'project-agent');
  assert.deepEqual(fromProject.normalized.antigravityAdditionalDirectories, ['/shared/a', '/proj/x']);

  const fromThread = resolveAntigravityLayeredOptions({
    globalOptions: { antigravityAgent: 'global-agent', antigravityAdditionalDirectories: ['/shared/a'] },
    projectOverrides: { agent: 'project-agent', additionalDirectories: ['/proj/x'] },
    threadOverrides: { agent: 'thread-agent', additionalDirectories: ['/thread/y', '/proj/x'] },
  });
  assert.equal(fromThread.ok, true);
  assert.equal(fromThread.normalized.antigravityAgent, 'thread-agent');
  assert.deepEqual(fromThread.normalized.antigravityAdditionalDirectories, ['/shared/a', '/proj/x', '/thread/y']);

  // Explicit empty string clears inherited agent back to default (none).
  const clearedAgent = resolveAntigravityLayeredOptions({
    globalOptions: { antigravityAgent: 'global-agent' },
    projectOverrides: { agent: 'project-agent' },
    threadOverrides: { agent: '' },
  });
  assert.equal(clearedAgent.ok, true);
  assert.equal(clearedAgent.normalized.antigravityAgent, '');

  // replaceAdditionalDirectories overrides inherited dirs cleanly at project or thread scope.
  const projectReplaced = resolveAntigravityLayeredOptions({
    globalOptions: { antigravityAdditionalDirectories: ['/global/one'] },
    projectOverrides: { additionalDirectories: ['/proj/only'], replaceAdditionalDirectories: true },
    threadOverrides: { additionalDirectories: ['/thread/extra'] },
  });
  assert.equal(projectReplaced.ok, true);
  assert.deepEqual(projectReplaced.normalized.antigravityAdditionalDirectories, ['/proj/only', '/thread/extra']);

  const threadReplaced = resolveAntigravityLayeredOptions({
    globalOptions: { antigravityAdditionalDirectories: ['/global/one'] },
    projectOverrides: { additionalDirectories: ['/proj/two'] },
    threadOverrides: { additionalDirectories: [], replaceAdditionalDirectories: true },
  });
  assert.equal(threadReplaced.ok, true);
  assert.deepEqual(threadReplaced.normalized.antigravityAdditionalDirectories, []);

  // Strict validation rejects control chars, NUL bytes, leading '-', non-strings, excessive length/count.
  assert.equal(
    resolveAntigravityLayeredOptions({ projectOverrides: { agent: '-bad-flag' } }).ok,
    false
  );
  assert.equal(
    resolveAntigravityLayeredOptions({ threadOverrides: { agent: 'bad\u0000agent' } }).ok,
    false
  );
  assert.equal(
    resolveAntigravityLayeredOptions({ threadOverrides: { agent: 'a'.repeat(ANTIGRAVITY_MAX_AGENT_LENGTH + 1) } }).ok,
    false
  );
  assert.equal(
    resolveAntigravityLayeredOptions({ projectOverrides: { additionalDirectories: ['--inject'] } }).ok,
    false
  );
  assert.equal(
    resolveAntigravityLayeredOptions({ threadOverrides: { additionalDirectories: ['/ok', 123] } }).ok,
    false
  );
  assert.equal(
    resolveAntigravityLayeredOptions({
      threadOverrides: { additionalDirectories: [`/${'x'.repeat(ANTIGRAVITY_MAX_DIR_LENGTH)}`] },
    }).ok,
    false
  );
  const tooMany = Array.from({ length: ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES + 1 }, (_, i) => `/dir/${i}`);
  assert.equal(
    resolveAntigravityLayeredOptions({ globalOptions: { antigravityAdditionalDirectories: tooMany } }).ok,
    false
  );
  // Merged count exceeding limit across scopes is also rejected.
  const halfDirs = Array.from({ length: 40 }, (_, i) => `/g/${i}`);
  const moreDirs = Array.from({ length: 30 }, (_, i) => `/t/${i}`);
  assert.equal(
    resolveAntigravityLayeredOptions({
      globalOptions: { antigravityAdditionalDirectories: halfDirs },
      threadOverrides: { additionalDirectories: moreDirs },
    }).ok,
    false
  );

  // commandForModel renders resolved agent & additional dirs onto `agy acp`.
  const cmd = commandForModel(
    { id: 'antigravity:gemini-4-neon', providerId: 'antigravity', slug: 'gemini-4-neon' },
    { prompt: 'hi', projectPath: '/repo', accessMode: 'workspace-write', providerOptions: fromThread.normalized }
  );
  assert.ok(cmd.includes('--agent') && cmd[cmd.indexOf('--agent') + 1] === 'thread-agent');
  assert.deepEqual(antigravityExtraDirsFromArgs(cmd), ['/shared/a', '/proj/x', '/thread/y']);

  // Relative additionalDirectories resolve against cwd before deduplicating, and
  // non-boolean replaceAdditionalDirectories is rejected.
  const relResolved = resolveAntigravityLayeredOptions({
    globalOptions: { antigravityAdditionalDirectories: ['./sub', '../shared'] },
    projectOverrides: { additionalDirectories: ['sub/', '/repo/sub'] },
    threadOverrides: { additionalDirectories: ['../shared/'] },
    cwd: '/repo',
  });
  assert.equal(relResolved.ok, true);
  assert.deepEqual(relResolved.normalized.antigravityAdditionalDirectories, ['/repo/sub', '/shared']);

  const badReplace = resolveAntigravityLayeredOptions({
    projectOverrides: { replaceAdditionalDirectories: 'yes' },
  });
  assert.equal(badReplace.ok, false);
});

await check('ACP driver resolves relative additionalDirectories against cwd before dedupe and outside-cwd downgrade', async () => {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-reldir-')));
  const wsDir = path.join(tmpRoot, 'workspace');
  const subDir = path.join(wsDir, 'sub');
  const sharedDir = path.join(tmpRoot, 'shared');
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });
  try {
    const model = {
      id: 'antigravity:gemini-4-neon',
      providerId: 'antigravity',
      slug: 'gemini-4-neon',
      reasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'high',
    };
    const runRelativeScenario = async ({ additionalDirectories = [], extraWorkspaceDirs = [] }) => {
      const sent = [];
      const child = {
        stdin: {
          write(line) {
            const msg = JSON.parse(line);
            sent.push(msg);
            queueMicrotask(() => {
              if (msg.method === 'initialize') {
                driver.handleMessage({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: 1,
                    agentInfo: { version: '1.5.20' },
                    agentCapabilities: {
                      sessionCapabilities: { additionalDirectories: {} },
                    },
                  },
                });
              } else if (msg.method === 'session/new') {
                driver.handleMessage({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    sessionId: 'sess-rel',
                    modes: { availableModes: [{ id: 'default' }, { id: 'accept-edits' }] },
                  },
                });
              } else if (msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
                driver.handleMessage({ jsonrpc: '2.0', id: msg.id, result: {} });
              } else if (msg.method === 'session/prompt') {
                driver.handleMessage({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
              }
            });
          },
        },
      };
      let ended = false;
      const driver = createAntigravityAcpDriver({
        child,
        cwd: wsDir,
        model,
        promptText: 'hi',
        accessMode: 'workspace-write',
        additionalDirectories,
        extraWorkspaceDirs,
        callbacks: {
          onSessionId: () => {},
          onReasoning: () => {},
          onActivity: () => {},
          onText: () => {},
          onTurnEnd: () => {
            ended = true;
          },
          onFatal: (err) => {
            throw new Error(`unexpected fatal: ${err}`);
          },
        },
      });
      await driver.start();
      assert.equal(ended, true);
      return sent;
    };

    // 1. Inside-cwd relative dir `./sub` resolves to absolute path, deduplicates with `sub/`, and keeps `accept-edits`.
    const insideSent = await runRelativeScenario({
      additionalDirectories: ['./sub'],
      extraWorkspaceDirs: ['sub/'],
    });
    assert.deepEqual(insideSent.find((m) => m.method === 'session/new').params.additionalDirectories, [subDir]);
    assert.equal(insideSent.find((m) => m.method === 'session/set_mode').params.modeId, 'accept-edits');

    // 2. Outside-cwd relative dir `../shared` (including from argv extraWorkspaceDirs) resolves to absolute path and downgrades to `default`.
    const outsideSent = await runRelativeScenario({
      additionalDirectories: ['./sub'],
      extraWorkspaceDirs: ['../shared', '../shared/'],
    });
    assert.deepEqual(outsideSent.find((m) => m.method === 'session/new').params.additionalDirectories, [
      subDir,
      sharedDir,
    ]);
    assert.equal(outsideSent.find((m) => m.method === 'session/set_mode').params.modeId, 'default');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

await check('ACP driver advertises terminal-auth and passes additionalDirectories on session/new, session/resume, session/load when advertised', async () => {
  const model = {
    id: 'antigravity:gemini-4-neon',
    providerId: 'antigravity',
    slug: 'gemini-4-neon',
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'high',
  };

  const runScenario = async ({ advertiseAdditionalDirs, resumeSessionId = null, resumeFailCode = null }) => {
    const sent = [];
    const child = {
      stdin: {
        write(line) {
          const msg = JSON.parse(line);
          sent.push(msg);
          queueMicrotask(() => {
            if (msg.method === 'initialize') {
              driver.handleMessage({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentInfo: { version: '1.5.20' },
                  agentCapabilities: {
                    sessionCapabilities: {
                      resume: {},
                      load: {},
                      ...(advertiseAdditionalDirs ? { additionalDirectories: {} } : {}),
                    },
                  },
                },
              });
            } else if (msg.method === 'session/resume') {
              if (resumeFailCode) {
                driver.handleMessage({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: resumeFailCode, message: 'Method not found' },
                });
              } else {
                driver.handleMessage({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { modes: { availableModes: [{ id: 'default' }, { id: 'accept-edits' }] } },
                });
              }
            } else if (msg.method === 'session/load') {
              driver.handleMessage({
                jsonrpc: '2.0',
                id: msg.id,
                result: { modes: { availableModes: [{ id: 'default' }, { id: 'accept-edits' }] } },
              });
            } else if (msg.method === 'session/new') {
              driver.handleMessage({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessionId: 'sess-add-dir',
                  modes: { availableModes: [{ id: 'default' }, { id: 'accept-edits' }] },
                },
              });
            } else if (msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
              driver.handleMessage({ jsonrpc: '2.0', id: msg.id, result: {} });
            } else if (msg.method === 'session/prompt') {
              driver.handleMessage({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            }
          });
        },
      },
    };

    let ended = false;
    const driver = createAntigravityAcpDriver({
      child,
      cwd: '/tmp/workspace',
      model,
      promptText: 'hi',
      resumeSessionId,
      accessMode: 'workspace-write',
      additionalDirectories: ['/tmp/extra-a', '/tmp/extra-b'],
      extraWorkspaceDirs: ['/tmp/extra-b', '/tmp/extra-c'],
      callbacks: {
        onSessionId: () => {},
        onReasoning: () => {},
        onActivity: () => {},
        onText: () => {},
        onTurnEnd: () => {
          ended = true;
        },
        onFatal: (err) => {
          throw new Error(`unexpected fatal: ${err}`);
        },
      },
    });
    await driver.start();
    assert.equal(ended, true);
    return sent;
  };

  // 1. session/new with advertised additionalDirectories + terminal-auth clientCapabilities
  const newSent = await runScenario({ advertiseAdditionalDirs: true });
  const initReq = newSent.find((m) => m.method === 'initialize');
  assert.equal(initReq.params.clientCapabilities.auth?.terminal, true);
  assert.equal(initReq.params.clientCapabilities._meta?.['terminal-auth'], true);
  const newReq = newSent.find((m) => m.method === 'session/new');
  assert.deepEqual(newReq.params.additionalDirectories, ['/tmp/extra-a', '/tmp/extra-b', '/tmp/extra-c']);
  // Outside extra dirs must keep workspace-write on `default` (not `accept-edits`).
  const modeReq = newSent.find((m) => m.method === 'session/set_mode');
  assert.equal(modeReq.params.modeId, 'default');

  // 2. session/resume with advertised additionalDirectories
  const resumeSent = await runScenario({ advertiseAdditionalDirs: true, resumeSessionId: 'prev-1' });
  const resumeReq = resumeSent.find((m) => m.method === 'session/resume');
  assert.deepEqual(resumeReq.params.additionalDirectories, ['/tmp/extra-a', '/tmp/extra-b', '/tmp/extra-c']);

  // 3. session/load fallback (resume returns -32601) also forwards additionalDirectories
  const loadSent = await runScenario({
    advertiseAdditionalDirs: true,
    resumeSessionId: 'prev-2',
    resumeFailCode: -32601,
  });
  const loadReq = loadSent.find((m) => m.method === 'session/load');
  assert.deepEqual(loadReq.params.additionalDirectories, ['/tmp/extra-a', '/tmp/extra-b', '/tmp/extra-c']);

  // 4. Older server without sessionCapabilities.additionalDirectories omits the param
  const legacySent = await runScenario({ advertiseAdditionalDirs: false });
  const legacyNew = legacySent.find((m) => m.method === 'session/new');
  assert.equal('additionalDirectories' in legacyNew.params, false);
});

await check('Antigravity warm session manager isolates sessions by effective agent and additionalDirectories', async () => {
  let spawnCount = 0;
  let terminateCount = 0;
  const manager = createAntigravitySessionManager({
    spawnProcess: () => {
      spawnCount += 1;
      const child = Object.assign(new EventEmitter(), {
        pid: 1000 + spawnCount,
        exitCode: null,
        signalCode: null,
        killed: false,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        stdin: { write: () => true, destroyed: false, writableEnded: false },
      });
      return child;
    },
    terminateProcess: async (child) => {
      terminateCount += 1;
      child.killed = true;
      child.exitCode = 0;
    },
    trackShutdown: () => {},
  });

  const lease1 = await manager.acquire({
    threadId: 'thread-iso',
    cwd: '/repo',
    accessMode: 'workspace-write',
    commandArgs: ['agy', 'acp', '--process-per-session'],
    agent: 'reviewer',
    additionalDirectories: ['/extra/a'],
    resumeSessionId: 'sess-1',
  });
  assert.equal(lease1.reused, false);
  lease1.entry.initialized = { agentVersion: '1.5.20', agentCapabilities: {} };
  lease1.entry.sessionId = 'sess-1';
  await lease1.release({ keepAlive: true });

  // Matching agent + additionalDirectories reuses warm worker.
  const lease2 = await manager.acquire({
    threadId: 'thread-iso',
    cwd: '/repo',
    accessMode: 'workspace-write',
    commandArgs: ['agy', 'acp', '--process-per-session'],
    agent: 'reviewer',
    additionalDirectories: ['/extra/a'],
    resumeSessionId: 'sess-1',
  });
  assert.equal(lease2.reused, true);
  assert.equal(spawnCount, 1);
  await lease2.release({ keepAlive: true });

  // Changing agent forces a fresh worker even with identical commandArgs.
  const lease3 = await manager.acquire({
    threadId: 'thread-iso',
    cwd: '/repo',
    accessMode: 'workspace-write',
    commandArgs: ['agy', 'acp', '--process-per-session'],
    agent: 'architect',
    additionalDirectories: ['/extra/a'],
    resumeSessionId: 'sess-1',
  });
  assert.equal(lease3.reused, false);
  assert.equal(spawnCount, 2);
  assert.equal(terminateCount, 1);
  lease3.entry.initialized = { agentVersion: '1.5.20', agentCapabilities: {} };
  lease3.entry.sessionId = 'sess-1';
  await lease3.release({ keepAlive: true });

  // Changing additionalDirectories also forces a fresh worker.
  const lease4 = await manager.acquire({
    threadId: 'thread-iso',
    cwd: '/repo',
    accessMode: 'workspace-write',
    commandArgs: ['agy', 'acp', '--process-per-session'],
    agent: 'architect',
    additionalDirectories: ['/extra/a', '/extra/b'],
    resumeSessionId: 'sess-1',
  });
  assert.equal(lease4.reused, false);
  assert.equal(spawnCount, 3);
  assert.equal(terminateCount, 2);
  await lease4.release({ keepAlive: false });
  await manager.shutdown();
});

await check('fake: live subagent completion reports done/killed while parent turn stays open', async () => {
  await withAgyHome(async ({ home }) => {
    const sid = 'e1111111-2222-4333-8444-555555555555';
    const cid1 = 'f1111111-2222-4333-8444-555555555555';
    const cid2 = 'f2222222-2222-4333-8444-555555555555';
    const brain = (id, ...parts) => path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', ...parts);
    fs.mkdirSync(brain(sid, 'subagents'), { recursive: true });
    fs.mkdirSync(brain(sid, 'messages'), { recursive: true });
    fs.mkdirSync(brain(cid1, 'messages'), { recursive: true });
    fs.mkdirSync(brain(cid2, 'messages'), { recursive: true });
    fs.writeFileSync(brain(sid, 'subagents', `${cid1}.json`), JSON.stringify({ conversationId: cid1, state: 'SUBAGENT_STATE_ALIVE' }));
    fs.writeFileSync(brain(sid, 'subagents', `${cid2}.json`), JSON.stringify({ conversationId: cid2, state: 'SUBAGENT_STATE_ALIVE' }));
    fs.writeFileSync(
      brain(cid1, 'messages', 'launch.json'),
      JSON.stringify({ id: 'launch-1', sender: sid, sourceMetadata: { tool: { toolCall: { id: 'sub-live-1' } } } })
    );
    fs.writeFileSync(
      brain(cid2, 'messages', 'launch.json'),
      JSON.stringify({ id: 'launch-2', sender: sid, sourceMetadata: { tool: { toolCall: { id: 'sub-live-2' } } } })
    );

    const pMain = deferred();
    const agent = fakeAgent({
      childWatchPollMs: 25,
      staleCommandTimeoutMs: 0,
      respond: (method) => {
        if (method === 'initialize') return { agentInfo: { version: '1.5.23' }, agentCapabilities: {} };
        if (method === 'session/new') return { sessionId: sid };
        if (method === 'session/set_model' || method === 'session/set_mode') return {};
        if (method === 'session/prompt') return pMain.promise;
        return {};
      },
    });
    void agent.driver.start();
    await tick(25);

    agent.notify({ sessionUpdate: 'tool_call', toolCallId: 'sub-live-1', name: 'invoke_subagent', kind: 'other', status: 'in_progress', rawInput: { Role: 'Researcher', Prompt: 'r1' } });
    agent.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-live-1', name: 'invoke_subagent', status: 'completed' });
    agent.notify({ sessionUpdate: 'tool_call', toolCallId: 'sub-live-2', name: 'invoke_subagent', kind: 'other', status: 'in_progress', rawInput: { Role: 'Builder', Prompt: 'b1' } });
    agent.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-live-2', name: 'invoke_subagent', status: 'completed' });
    await tick(60);
    assert.deepEqual(agent.events.done, [], 'subagents remain running until they report or are killed');

    // First subagent reports back while parent turn is still open.
    fs.writeFileSync(
      brain(sid, 'messages', 'rep-1.json'),
      JSON.stringify({ id: 'rep-1', sender: cid1, content: 'Live subagent finished early.' })
    );
    await tick(90);
    assert.equal(agent.events.turnEnds.length, 0, 'parent turn is still open');
    assert.deepEqual(
      agent.events.done,
      [['sub-live-1', { status: 'done', summary: 'Live subagent finished early.' }]],
      'first subagent marks done immediately while parent turn is still open'
    );

    // Second subagent is killed while parent turn is still open.
    fs.writeFileSync(brain(sid, 'subagents', `${cid2}.json`), JSON.stringify({ conversationId: cid2, state: 'SUBAGENT_STATE_KILLED' }));
    await tick(90);
    assert.equal(agent.events.turnEnds.length, 0, 'parent turn is still open');
    assert.deepEqual(
      agent.events.done,
      [
        ['sub-live-1', { status: 'done', summary: 'Live subagent finished early.' }],
        ['sub-live-2', { status: 'error' }],
      ],
      'second subagent marks error immediately when killed'
    );

    pMain.resolve({ stopReason: 'end_turn' });
    await tick(40);
    assert.equal(agent.events.turnEnds.length, 1);
    assert.equal(agent.events.done.length, 2, 'no duplicate onSubagentDone notifications at turn end');
  });
});

await check('fake: quiet non-daemon background command triggers check-in steer so agent can inspect and close it', async () => {
  const prompts = [];
  const p1 = deferred();
  const p2 = deferred();
  const agent = fakeAgent({
    staleCommandTimeoutMs: 120,
    staleCommandIdleMs: 50,
    steerAcceptWaitMs: 30,
    steerRetryDelayMs: 20,
    respond: (method, params) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.23' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-stale-cmd' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') {
        prompts.push(params.prompt);
        if (prompts.length === 1) return p1.promise;
        // Simulate agy superseding prompt 1 when the check-in steer arrives.
        p1.resolve({ stopReason: 'end_turn' });
        return p2.promise;
      }
      return {};
    },
  });
  void agent.driver.start();
  await tick(25);

  const waitFor = async (predicate, timeoutMs = 1000, stepMs = 15) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await tick(stepMs);
    return predicate();
  };

  // Agent launches a command that hangs in background, then finishes its reply.
  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'cmd-hang-1',
    name: 'run_command',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { CommandLine: 'wrangler containers info abc123', WaitMsBeforeAsync: 10000 },
  });
  agent.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All work is done.' } });
  agent.notify({ sessionUpdate: 'usage_update', used: 1000, size: 100000 });

  assert.equal(
    await waitFor(() => prompts.length === 2 && agent.events.activities.has('antigravity-stale-command-1'), 1000),
    true,
    'check-in steer sent and activity emitted once turn and background command go quiet'
  );
  const checkInText = prompts[1].map((block) => block.text ?? '').join('\n');
  assert.match(checkInText, /wrangler containers info abc123/);
  assert.match(checkInText, /manage_task/);
  const activity = agent.events.activities.get('antigravity-stale-command-1');
  assert.ok(activity, 'check-in activity emitted');
  assert.match(activity.title, /Checked in on a quiet background command/);

  // Agent wakes up, kills the hanging command, and ends the steered prompt.
  agent.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd-hang-1', name: 'run_command', kind: 'execute', status: 'cancelled' });
  agent.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Closed the hanging command.' } });
  p2.resolve({ stopReason: 'end_turn' });
  assert.equal(await waitFor(() => agent.events.turnEnds.length === 1, 500), true, 'turn completes cleanly once agent closes the hanging command');
  assert.equal(agent.events.fatal, null);
});

await check('fake: stale-command watchdog skips daemons/schedules/active subagents, caps nudges, and falls back on steer failure', async () => {
  const waitFor = async (predicate, timeoutMs = 1000, stepMs = 15) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await tick(stepMs);
    return predicate();
  };

  // 1. Daemons (including late IsDaemon update) and schedule tools never trigger check-ins;
  //    fresh output defers check-ins on normal commands.
  const daemonPrompts = [];
  const pDaemon = deferred();
  const daemonAgent = fakeAgent({
    staleCommandTimeoutMs: 80,
    staleCommandIdleMs: 40,
    steerAcceptWaitMs: 20,
    respond: (method, params) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.23' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-daemon-skip' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') {
        daemonPrompts.push(params.prompt);
        return pDaemon.promise;
      }
      return {};
    },
  });
  void daemonAgent.driver.start();
  await tick(25);
  // Starts without rawInput, then updates to IsDaemon: true before timeout.
  daemonAgent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'cmd-late-daemon',
    name: 'run_command',
    kind: 'execute',
    status: 'in_progress',
  });
  daemonAgent.notify({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'cmd-late-daemon',
    name: 'run_command',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { CommandLine: 'bun run dev', IsDaemon: true },
  });
  daemonAgent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'sched-1',
    name: 'schedule',
    kind: 'other',
    status: 'in_progress',
    rawInput: { DurationSeconds: 600, Prompt: 'check later' },
  });
  await tick(180);
  assert.equal(daemonPrompts.length, 1, 'daemons (even late-updated) and schedules must not trigger stale-command check-ins');

  // Fresh command output keeps resetting the silence window.
  daemonAgent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'cmd-chatty',
    name: 'run_command',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { CommandLine: 'cargo build' },
  });
  for (let i = 1; i <= 3; i += 1) {
    await tick(45);
    daemonAgent.notify({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'cmd-chatty',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawOutput: `compiling step ${i}`,
    });
  }
  assert.equal(daemonPrompts.length, 1, 'commands actively producing output must not trigger stale-command check-ins');
  daemonAgent.driver.dispose();

  // 2. Active subagents defer stale-command check-ins; once subagent finishes, check-in fires and strictly caps at maxStaleCommandNudges=1.
  await withAgyHome(async ({ home }) => {
    const sid = 'a1111111-2222-4333-8444-555555555555';
    const cid = 'b1111111-2222-4333-8444-555555555555';
    const brain = (id, ...parts) => path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', ...parts);
    fs.mkdirSync(brain(sid, 'subagents'), { recursive: true });
    fs.mkdirSync(brain(sid, 'messages'), { recursive: true });
    fs.mkdirSync(brain(cid, 'messages'), { recursive: true });
    fs.mkdirSync(brain(cid, 'logs'), { recursive: true });
    fs.writeFileSync(brain(sid, 'subagents', `${cid}.json`), JSON.stringify({ conversationId: cid, state: 'SUBAGENT_STATE_ALIVE' }));
    fs.writeFileSync(
      brain(cid, 'messages', 'launch.json'),
      JSON.stringify({ id: 'launch', sender: sid, sourceMetadata: { tool: { toolCall: { id: 'sub-wait' } } } })
    );
    // Child is mid-step (ended on a tool call), so a progress send_message must NOT prematurely finalize it.
    fs.writeFileSync(
      brain(cid, 'logs', 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'send_message' }] })}\n`
    );

    const prompts = [];
    const deferreds = [];
    const subAgent = fakeAgent({
      childWatchPollMs: 25,
      staleCommandTimeoutMs: 70,
      staleCommandIdleMs: 30,
      maxStaleCommandNudges: 1,
      steerAcceptWaitMs: 20,
      steerRetryDelayMs: 15,
      respond: (method, params) => {
        if (method === 'initialize') return { agentInfo: { version: '1.5.23' }, agentCapabilities: {} };
        if (method === 'session/new') return { sessionId: sid };
        if (method === 'session/set_model' || method === 'session/set_mode') return {};
        if (method === 'session/prompt') {
          prompts.push(params.prompt);
          const d = deferred();
          if (deferreds.length > 0) deferreds[deferreds.length - 1].resolve({ stopReason: 'end_turn' });
          deferreds.push(d);
          return d.promise;
        }
        return {};
      },
    });
    void subAgent.driver.start();
    await tick(25);
    subAgent.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'cmd-hang-sub',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'sleep 999' },
    });
    subAgent.notify({ sessionUpdate: 'tool_call', toolCallId: 'sub-wait', name: 'invoke_subagent', kind: 'other', status: 'in_progress', rawInput: { Role: 'Worker', Prompt: 'work' } });
    subAgent.notify({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-wait', name: 'invoke_subagent', status: 'completed' });
    // Progress message while subagent is still mid-step keeps subagent running.
    fs.writeFileSync(brain(sid, 'messages', 'rep.json'), JSON.stringify({ id: 'rep', sender: cid, content: 'Subagent done.' }));
    await tick(120);
    assert.equal(subAgent.events.done.length, 0, 'live polling waits while subagent transcript still has pending tool call');
    assert.equal(prompts.length, 1, 'no stale-command check-in while a subagent is still running');

    // Subagent finishes its final step -> marks done live, then exactly 1 check-in fires (not 2 even past 3x backoff = 210ms).
    fs.appendFileSync(
      brain(cid, 'logs', 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Finished.' })}\n`
    );
    assert.equal(await waitFor(() => subAgent.events.done.length === 1, 600), true, 'subagent marks done once its step finishes');
    assert.equal(await waitFor(() => prompts.length === 2, 600), true, 'first stale-command check-in fires after subagent finishes');
    // Wait past the 3x backoff window (210ms) to prove maxStaleCommandNudges=1 actually caps nudges.
    await tick(320);
    assert.equal(prompts.length, 2, 'capped strictly at maxStaleCommandNudges=1 even past 2nd nudge deadline');
    subAgent.driver.dispose();
  });

  // 3. If check-in steer fails on a wedged runtime, inactivity timeout is no longer suppressed forever.
  const pWedged = deferred();
  let promptCalls = 0;
  const wedgedAgent = fakeAgent({
    promptInactivityTimeoutMs: 120,
    staleCommandTimeoutMs: 60,
    staleCommandIdleMs: 30,
    steerAcceptWaitMs: 20,
    steerRetryDelayMs: 10,
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.23' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-wedged' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') {
        promptCalls += 1;
        if (promptCalls === 1) return pWedged.promise;
        return { error: { code: -32603, message: 'session wedged' } };
      }
      return {};
    },
  });
  void wedgedAgent.driver.start();
  await tick(25);
  wedgedAgent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'cmd-wedged',
    name: 'run_command',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { CommandLine: 'hung-binary' },
  });
  assert.equal(await waitFor(() => Boolean(wedgedAgent.events.fatal), 800), true, 'inactivity timeout fires when stale-command steer fails');
  assert.match(wedgedAgent.events.fatal ?? '', /stopped responding|timed out/i);

  // 4. cancel() suppresses stale-command check-ins during its cancel wait, and a rejected steer replays a prior prompt completion.
  const pCancel = deferred();
  let cancelPrompts = 0;
  const cancelAgent = fakeAgent({
    staleCommandTimeoutMs: 50,
    staleCommandIdleMs: 20,
    steerAcceptWaitMs: 20,
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.23' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-cancel-stale' };
      if (method === 'session/set_model' || method === 'session/set_mode' || method === 'session/close') return {};
      if (method === 'session/prompt') {
        cancelPrompts += 1;
        return pCancel.promise;
      }
      return {};
    },
  });
  void cancelAgent.driver.start();
  await tick(25);
  cancelAgent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'cmd-cancel',
    name: 'run_command',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { CommandLine: 'sleep 100' },
  });
  const cancellingP = cancelAgent.driver.cancel();
  await tick(90);
  pCancel.resolve({ stopReason: 'cancelled' });
  assert.equal(await cancellingP, true, 'cancel settles cleanly without interference from staleCommandTimer');
  assert.equal(cancelPrompts, 1, 'no stale-command steer sent while cancelling');

  // Prior prompt resolving during a rejected steer must replay completion instead of orphaning the turn.
  const pPrior = deferred();
  let replayCalls = 0;
  const replayAgent = fakeAgent({
    staleCommandTimeoutMs: 0,
    steerAcceptWaitMs: 60,
    steerRetryDelayMs: 10,
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.23' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-replay' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') {
        replayCalls += 1;
        if (replayCalls === 1) return pPrior.promise;
        // Resolve the original prompt while the steer attempt is in-flight, then reject the steer with BUSY.
        setTimeout(() => pPrior.resolve({ stopReason: 'end_turn' }), 10);
        return new Promise((resolve) => setTimeout(() => resolve({ error: { message: 'already processing' } }), 25));
      }
      return {};
    },
  });
  void replayAgent.driver.start();
  await tick(25);
  const steered = await replayAgent.driver.steer('late steer');
  assert.equal(steered, false);
  assert.equal(await waitFor(() => replayAgent.events.turnEnds.length === 1, 500), true, 'buffered prior prompt completion replays when steer is rejected');
});

await check('fake: antigravityChildReports caches scanned inbox files, bounds content, and caps corrupt retries', async () => {
  await withAgyHome(async ({ home }) => {
    const sid = '11111111-2222-4333-8444-555555555555';
    const sid2 = '22222222-2222-4333-8444-555555555555';
    const cid1 = '33333333-2222-4333-8444-555555555555';
    const cid2 = '44444444-2222-4333-8444-555555555555';
    const messagesDir = (id) => path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'messages');
    fs.mkdirSync(messagesDir(sid), { recursive: true });
    fs.mkdirSync(messagesDir(sid2), { recursive: true });
    fs.writeFileSync(path.join(messagesDir(sid), 'noise.json'), JSON.stringify({ id: 'noise', sender: 'system', content: 'hi' }));
    fs.writeFileSync(path.join(messagesDir(sid), 'rep1.json'), JSON.stringify({ id: 'rep1', sender: cid1, content: 'A'.repeat(5000) }));
    fs.writeFileSync(path.join(messagesDir(sid), 'partial.json'), '{"sender":');
    fs.writeFileSync(path.join(messagesDir(sid), 'corrupt.json'), '<<<broken>>>');

    const cache = createAntigravityChildReportCache();
    const first = await antigravityChildReports(sid, cache);
    assert.equal(first.get(cid1)?.length, 4000, 'stored report is bounded to 4,000 chars');
    assert.equal(first.has('system'), false, 'non-UUID senders are not stored in reportsBySender');
    assert.equal(first.has(cid2), false);
    assert.equal(cache.seenFiles.has('noise.json'), true);
    assert.equal(cache.seenFiles.has('rep1.json'), true);
    assert.equal(cache.seenFiles.has('partial.json'), false, 'partial/invalid JSON must not be marked seen on first failure');
    assert.equal(cache.seenFiles.has('corrupt.json'), false);

    // Mutating an already-seen file must NOT be re-read; completing partial.json IS read on the next tick.
    fs.writeFileSync(path.join(messagesDir(sid), 'rep1.json'), 'NOT-JSON');
    fs.writeFileSync(path.join(messagesDir(sid), 'partial.json'), JSON.stringify({ id: 'rep2', sender: cid2, content: 'Second report' }));
    const second = await antigravityChildReports(sid, cache);
    assert.equal(second.get(cid1)?.length, 4000, 'cached report is preserved without re-reading');
    assert.equal(second.get(cid2), 'Second report', 'previously partial file is read once valid');
    assert.equal(cache.seenFiles.has('partial.json'), true);
    assert.equal(cache.seenFiles.has('corrupt.json'), false, 'corrupt file still below retry cap');

    // Third failed read marks permanently corrupt file seen so polling stops re-reading it.
    await antigravityChildReports(sid, cache);
    assert.equal(cache.seenFiles.has('corrupt.json'), true, 'permanently corrupt file marked seen after retry cap');

    // Switching parentSessionId resets the cache cleanly.
    const other = await antigravityChildReports(sid2, cache);
    assert.equal(other.size, 0);
    assert.equal(cache.seenFiles.size, 0);
  });
});

await check('fake: multi-hunk edit_file Edits array, multi-diff content aggregation, and approval.diff preview', async () => {
  const targetFile = path.join(fakeWorkspace, 'multi-hunk.js');
  const originalLines = [
    'const alpha = 1;',
    'const keep1 = 10;',
    'const keep2 = 20;',
    'const keep3 = 30;',
    'const keep4 = 40;',
    'const keep5 = 50;',
    'const keep6 = 60;',
    'const keep7 = 70;',
    'const beta = 2;',
    'const keep8 = 80;',
  ];
  fs.writeFileSync(targetFile, `${originalLines.join('\n')}\n`, 'utf8');

  // 1. Pre-edit diff placement directly from rawInput.Edits array
  const preEdit = antigravityEditDiff({
    path: targetFile,
    rawInput: {
      Path: targetFile,
      Edits: [
        { Target: 'const alpha = 1;', Replacement: 'const alpha = 100;\nconst alphaExtra = 101;' },
        { Target: 'const beta = 2;', Replacement: 'const beta = 200;' },
      ],
    },
  });
  assert.ok(preEdit, 'computes placed diff for Edits array');
  assert.equal(preEdit.snippetOnly, false);
  assert.equal(preEdit.additions, 3);
  assert.equal(preEdit.deletions, 2);
  assert.match(preEdit.patch, /@@ -1,4 \+1,5 @@/);
  assert.match(preEdit.patch, /@@ -6,5 \+7,5 @@/);

  // 2. extractAntigravityContentDiff aggregates all diff entries in content
  const multiContent = [
    { type: 'diff', path: targetFile, oldText: 'const alpha = 1;', newText: 'const alpha = 100;\nconst alphaExtra = 101;' },
    { type: 'diff', path: targetFile, oldText: 'const beta = 2;', newText: 'const beta = 200;' },
  ];
  const aggregatedUnplaced = extractAntigravityContentDiff(multiContent);
  assert.ok(aggregatedUnplaced);
  assert.equal(aggregatedUnplaced.path, targetFile);
  assert.equal(aggregatedUnplaced.additions, 3);
  assert.equal(aggregatedUnplaced.deletions, 2);
  assert.match(aggregatedUnplaced.patch, /\+const alphaExtra = 101;/);
  assert.match(aggregatedUnplaced.patch, /\+const beta = 200;/);

  // 3. Driver upsertToolCall preserves placed pre-edit patch across completed multi-diff update,
  //    and aggregates multi-diff content even when no pre-edit rawInput existed.
  const prompt = deferred();
  const capturedApprovals = [];
  const agent = fakeAgent({
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.25' }, agentCapabilities: {} };
      if (method === 'session/new') {
        return { sessionId: 'sess-multidiff', modes: { availableModes: [{ id: 'default' }, { id: 'auto' }] } };
      }
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return prompt.promise;
      return {};
    },
    accessMode: 'auto',
    onUserInput: (driver) => {
      const inputs = driver.getUserInputs();
      if (inputs.length) {
        capturedApprovals.push(inputs[0].approval);
        driver.answerUserInput(inputs[0].requestId, { permission: ['Allow once'] });
      }
    },
  });
  void agent.driver.start();
  await tick(20);

  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'edit-1',
    name: 'edit_file',
    kind: 'edit',
    status: 'pending',
    rawInput: {
      Path: targetFile,
      Edits: [
        { Target: 'const alpha = 1;', Replacement: 'const alpha = 100;\nconst alphaExtra = 101;' },
        { Target: 'const beta = 2;', Replacement: 'const beta = 200;' },
      ],
    },
  });

  // Request permission for an edit with multi-diff content: approval.diff should carry the unified diff.
  agent.ask('perm-edit-1', 'session/request_permission', {
    toolCall: {
      toolCallId: 'edit-1',
      name: 'edit_file',
      kind: 'edit',
      content: multiContent,
    },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  });
  await tick(20);
  assert.equal(capturedApprovals.length, 1);
  assert.ok(capturedApprovals[0].diff, 'approval includes unified diff preview');
  assert.match(capturedApprovals[0].diff, /@@ -1,4 \+1,5 @@/);
  assert.match(capturedApprovals[0].diff, /\+const beta = 200;/);

  // Completed update with multiple diff entries preserves total counts and placed patch.
  agent.notify({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'edit-1',
    name: 'edit_file',
    kind: 'edit',
    status: 'completed',
    content: multiContent,
  });
  const editActivity = agent.events.activities.get('edit-1');
  assert.equal(editActivity?.diff?.additions, 3);
  assert.equal(editActivity?.diff?.deletions, 2);
  assert.match(editActivity?.diff?.patch ?? '', /@@ -1,4 \+1,5 @@/, 'keeps placed pre-edit line numbers');

  // Second edit arriving only via tool_call_update.content still aggregates all hunks and synthesizes patch.
  agent.notify({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'edit-2',
    name: 'edit_file',
    kind: 'edit',
    status: 'completed',
    content: multiContent,
  });
  const edit2Activity = agent.events.activities.get('edit-2');
  assert.equal(edit2Activity?.diff?.additions, 3);
  assert.equal(edit2Activity?.diff?.deletions, 2);
  assert.match(edit2Activity?.diff?.patch ?? '', /\+const alphaExtra = 101;/);
  assert.match(edit2Activity?.diff?.patch ?? '', /\+const beta = 200;/);

  // Third permission with rawInput.Edits and no prior tool_call computes approval.diff from rawInput.
  agent.ask('perm-edit-3', 'session/request_permission', {
    toolCall: {
      toolCallId: 'edit-3',
      name: 'edit_file',
      kind: 'edit',
      rawInput: {
        Path: targetFile,
        Edits: [{ Target: 'const beta = 2;', Replacement: 'const beta = 300;' }],
      },
    },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  });
  await tick(20);
  assert.equal(capturedApprovals.length, 2);
  assert.match(capturedApprovals[1].diff ?? '', /\+const beta = 300;/);

  prompt.resolve({ stopReason: 'end_turn' });
  await tick(40);
  fs.rmSync(targetFile, { force: true });
});

await check('fake: ACP autoReview extraction, formatting, tool activity persistence, and approval card reason', async () => {
  assert.equal(extractAntigravityAutoReview({}), null);
  const autoApproved = extractAntigravityAutoReview({
    _meta: {
      antigravity: {
        autoReview: { decision: 'allow', mode: 'auto', trigger: { type: 'allow_rule', detail: 'read_file' } },
      },
    },
  });
  assert.deepEqual(autoApproved, {
    decision: 'auto_approved',
    mode: 'auto',
    triggerType: 'allow_rule',
    triggerDetail: 'read_file',
  });
  assert.equal(formatAntigravityAutoReviewReason(autoApproved)?.label, 'Auto-approved');

  const escalated = extractAntigravityAutoReview({
    toolCall: {
      _meta: {
        antigravity: {
          autoReview: {
            decision: 'escalated',
            mode: 'auto',
            trigger: { type: 'default_grant', detail: 'write_file(/)' },
          },
        },
      },
    },
  });
  assert.deepEqual(escalated, {
    decision: 'escalated',
    mode: 'auto',
    triggerType: 'default_grant',
    triggerDetail: 'write_file(/)',
  });
  const formattedEscalated = formatAntigravityAutoReviewReason(escalated);
  assert.match(formattedEscalated?.reason ?? '', /default grant: write_file\(\/\)/);
  assert.equal(formattedEscalated?.label, 'Escalated · write_file(/)');

  assert.match(
    formatAntigravityAutoReviewReason({ decision: 'escalated', triggerType: 'ask_rule', triggerDetail: 'rm -rf' })?.reason ?? '',
    /Ask rule \(rm -rf\)/
  );
  assert.equal(
    formatAntigravityAutoReviewReason({ decision: 'escalated', reason: 'Explicit upstream reason.' })?.reason,
    'Explicit upstream reason.'
  );

  // Driver integration: tool_call carries autoReview, completed update omits _meta -> preserved!
  const prompt = deferred();
  const capturedApprovals = [];
  const agent = fakeAgent({
    respond: (method) => {
      if (method === 'initialize') {
        return {
          agentInfo: { version: '1.5.25' },
          agentCapabilities: { _meta: { antigravity: { autoReview: true } } },
        };
      }
      if (method === 'session/new') {
        return { sessionId: 'sess-autoreview', modes: { availableModes: [{ id: 'default' }, { id: 'auto' }] } };
      }
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return prompt.promise;
      return {};
    },
    accessMode: 'auto',
    onUserInput: (driver) => {
      const inputs = driver.getUserInputs();
      if (inputs.length) {
        capturedApprovals.push(inputs[0].approval);
        driver.answerUserInput(inputs[0].requestId, { permission: ['Allow once'] });
      }
    },
  });
  void agent.driver.start();
  await tick(20);

  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'ar-1',
    name: 'read_file',
    kind: 'read',
    status: 'in_progress',
    _meta: {
      antigravity: {
        autoReview: { decision: 'auto_approved', mode: 'auto' },
      },
    },
  });
  agent.notify({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'ar-1',
    name: 'read_file',
    status: 'completed',
  });
  assert.deepEqual(agent.events.activities.get('ar-1')?.autoReview, {
    decision: 'auto_approved',
    mode: 'auto',
    label: 'Auto-approved',
  });

  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'ar-2',
    name: 'run_command',
    kind: 'execute',
    status: 'pending',
    rawInput: { CommandLine: 'curl https://example.com' },
  });
  agent.ask('perm-ar-2', 'session/request_permission', {
    _meta: {
      antigravity: {
        autoReview: {
          decision: 'escalated',
          mode: 'auto',
          trigger: { type: 'command_review', detail: 'network command' },
        },
      },
    },
    toolCall: {
      toolCallId: 'ar-2',
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'curl https://example.com' },
    },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  });
  await tick(20);
  assert.equal(capturedApprovals.length, 1);
  assert.match(capturedApprovals[0].reason ?? '', /Command review escalated this call \(network command\)/);
  assert.deepEqual(capturedApprovals[0].autoReview, {
    decision: 'escalated',
    mode: 'auto',
    triggerType: 'command_review',
    triggerDetail: 'network command',
    label: 'Escalated · network command',
  });
  assert.equal(agent.events.activities.get('ar-2')?.autoReview?.decision, 'escalated');

  prompt.resolve({ stopReason: 'end_turn' });
  await tick(40);
});

await check('fake: native ACP session/fork happy path and fallbacks never touch parent session', async () => {
  // 1. Happy path with sessionCapabilities.fork and warm sessionState that must NOT be reused in place
  const pHappy = deferred();
  const warmState = {
    initialized: {
      agentVersion: '1.5.25',
      agentCapabilities: {
        sessionCapabilities: { fork: {}, resume: {} },
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
    },
    sessionId: 'parent-sess-1',
    currentModelKey: 'gemini-3.8-flash-low:',
    currentModeId: 'default',
    availableModes: ['default'],
  };
  const happy = fakeAgent({
    resumeSessionId: 'parent-sess-1',
    forkSession: true,
    sessionState: warmState,
    systemPromptAppend: 'Follow workspace rules.',
    respond: (method) => {
      if (method === 'session/fork') {
        return { sessionId: 'forked-sess-2', modes: { availableModes: [{ id: 'default' }, { id: 'auto' }] } };
      }
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return pHappy.promise;
      return {};
    },
  });
  void happy.driver.start();
  await tick(25);
  const forkReq = happy.sent.find((m) => m.method === 'session/fork');
  assert.ok(forkReq, 'sends session/fork');
  assert.equal(forkReq.params.sessionId, 'parent-sess-1');
  assert.equal(forkReq.params._meta?.antigravity?.systemPrompt?.append, 'Follow workspace rules.');
  assert.equal(happy.sent.some((m) => m.method === 'session/resume' || m.method === 'session/load' || m.method === 'session/new'), false);
  assert.equal(warmState.sessionId, 'forked-sess-2');
  assert.deepEqual(happy.events.sessionIds, ['forked-sess-2']);
  const happyPromptReq = happy.sent.find((m) => m.method === 'session/prompt');
  assert.equal(happyPromptReq?.params?.sessionId, 'forked-sess-2');
  pHappy.resolve({ stopReason: 'end_turn' });
  await tick(30);
  assert.equal(happy.events.turnEnds.length, 1);

  // 2. Missing fork capability -> fallback to session/new without ever calling session/resume or session/load
  const noCap = fakeAgent({
    resumeSessionId: 'parent-sess-2',
    forkSession: true,
    respond: (method) => {
      if (method === 'initialize') {
        return { agentInfo: { version: '1.5.22' }, agentCapabilities: { sessionCapabilities: { resume: {} } } };
      }
      if (method === 'session/new') return { sessionId: 'fresh-sess-nocap' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return { stopReason: 'end_turn' };
      return {};
    },
  });
  await noCap.driver.start();
  assert.equal(noCap.events.resumeFallbacks, 1);
  assert.equal(noCap.sent.some((m) => m.method === 'session/fork' || m.method === 'session/resume' || m.method === 'session/load'), false);
  assert.equal(noCap.sent.some((m) => m.method === 'session/new'), true);
  assert.deepEqual(noCap.events.sessionIds, ['fresh-sess-nocap']);

  // 3. -32601 (method not found) and -32002 (session not found) fall back to session/new
  for (const code of [-32601, -32002]) {
    const fb = fakeAgent({
      resumeSessionId: `parent-${code}`,
      forkSession: true,
      respond: (method) => {
        if (method === 'initialize') {
          return { agentInfo: { version: '1.5.25' }, agentCapabilities: { sessionCapabilities: { fork: {}, resume: {} } } };
        }
        if (method === 'session/fork') return { error: { code, message: `err ${code}` } };
        if (method === 'session/new') return { sessionId: `fresh-${code}` };
        if (method === 'session/set_model' || method === 'session/set_mode') return {};
        if (method === 'session/prompt') return { stopReason: 'end_turn' };
        return {};
      },
    });
    await fb.driver.start();
    assert.equal(fb.events.resumeFallbacks, 1, `fallback called for ${code}`);
    assert.equal(fb.sent.some((m) => m.method === 'session/resume' || m.method === 'session/load'), false);
    assert.equal(fb.sent.some((m) => m.method === 'session/new'), true);
    assert.deepEqual(fb.events.sessionIds, [`fresh-${code}`]);
    assert.equal(fb.events.fatal, null);
  }
});

await check('fake: strict -32002 warm-session recovery on set_model and initial prompt (at most once)', async () => {
  // 1. Recovery when session/set_model returns -32002 on a warm reused session
  const warmForModel = {
    initialized: { agentVersion: '1.5.25', agentCapabilities: {} },
    sessionId: 'stale-warm-1',
    currentModelKey: 'older-model:',
    currentModeId: 'default',
    availableModes: ['default'],
    systemPromptAppendApplied: 'old',
  };
  let setModelCalls = 0;
  const recoverModel = fakeAgent({
    resumeSessionId: 'stale-warm-1',
    sessionState: warmForModel,
    respond: (method, params) => {
      if (method === 'session/set_model') {
        setModelCalls += 1;
        if (params.sessionId === 'stale-warm-1') {
          return { error: { code: -32002, message: 'Session not found' } };
        }
        return {};
      }
      if (method === 'session/new') return { sessionId: 'recovered-sess-1' };
      if (method === 'session/set_mode') return {};
      if (method === 'session/prompt') return { stopReason: 'end_turn' };
      return {};
    },
  });
  await recoverModel.driver.start();
  assert.equal(recoverModel.events.fatal, null);
  assert.equal(recoverModel.events.resumeFallbacks, 1);
  assert.equal(setModelCalls, 2);
  assert.equal(warmForModel.sessionId, 'recovered-sess-1');
  assert.equal(recoverModel.events.sessionIds.at(-1), 'recovered-sess-1');
  assert.equal(recoverModel.events.turnEnds.length, 1);

  // 2. Recovery when initial session/prompt returns -32002 on a warm reused session
  const warmForPrompt = {
    initialized: { agentVersion: '1.5.25', agentCapabilities: {} },
    sessionId: 'stale-warm-2',
    currentModelKey: 'gemini-3.8-flash-low:',
    currentModeId: 'default',
    availableModes: ['default'],
  };
  let promptAttempts = 0;
  const recoverPrompt = fakeAgent({
    resumeSessionId: 'stale-warm-2',
    sessionState: warmForPrompt,
    respond: (method, params) => {
      if (method === 'session/new') return { sessionId: 'recovered-sess-2' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') {
        promptAttempts += 1;
        if (params.sessionId === 'stale-warm-2') {
          return { error: { code: -32002, message: 'Session not found' } };
        }
        return { stopReason: 'end_turn' };
      }
      return {};
    },
  });
  await recoverPrompt.driver.start();
  assert.equal(recoverPrompt.events.fatal, null);
  assert.equal(recoverPrompt.events.resumeFallbacks, 1);
  assert.equal(promptAttempts, 2);
  assert.equal(warmForPrompt.sessionId, 'recovered-sess-2');
  assert.equal(recoverPrompt.events.sessionIds.at(-1), 'recovered-sess-2');
  assert.equal(recoverPrompt.events.turnEnds.length, 1);

  // 3. Recovery runs at most once: repeated -32002 on recovered session fails cleanly
  const warmLoop = {
    initialized: { agentVersion: '1.5.25', agentCapabilities: {} },
    sessionId: 'stale-warm-3',
    currentModelKey: 'gemini-3.8-flash-low:',
    currentModeId: 'default',
    availableModes: ['default'],
  };
  let loopPrompts = 0;
  const noLoop = fakeAgent({
    resumeSessionId: 'stale-warm-3',
    sessionState: warmLoop,
    respond: (method) => {
      if (method === 'session/new') return { sessionId: 'recovered-sess-3' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') {
        loopPrompts += 1;
        return { error: { code: -32002, message: 'Session not found' } };
      }
      return {};
    },
  });
  await noLoop.driver.start();
  assert.equal(noLoop.events.resumeFallbacks, 1);
  assert.equal(loopPrompts, 2);
  assert.match(noLoop.events.fatal ?? '', /Session not found/);
});

await check('fake: run_workflow child completes cleanly without 1:1 subagent dir', async () => {
  assert.equal(ANTIGRAVITY_WORKFLOW_TOOLS.has('run_workflow'), true);
  const prompt = deferred();
  const agent = fakeAgent({
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { version: '1.5.25' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-workflow' };
      if (method === 'session/set_model' || method === 'session/set_mode') return {};
      if (method === 'session/prompt') return prompt.promise;
      return {};
    },
    childWatchPollMs: 50,
  });
  void agent.driver.start();
  await tick(20);

  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'wf-1',
    name: 'run_workflow',
    kind: 'other',
    status: 'in_progress',
    rawInput: { Description: 'Audit 12 modules in parallel' },
  });
  assert.equal(agent.events.spawned.length, 1);
  assert.equal(agent.events.spawned[0].role, 'Audit 12 modules in parallel');
  assert.equal(agent.events.spawned[0].isWorkflow, true);
  assert.equal(agent.events.activities.get('wf-1')?.title, 'Workflow - Audit 12 modules in parallel');

  // Workflow finishes cleanly without creating a subagents/<child>.json directory.
  agent.notify({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'wf-1',
    name: 'run_workflow',
    status: 'completed',
    rawOutput: { output: 'All 12 modules audited.' },
  });
  assert.deepEqual(agent.events.done, [['wf-1', { status: 'done', summary: 'All 12 modules audited.' }]]);

  prompt.resolve({ stopReason: 'end_turn' });
  await tick(40);
  assert.equal(agent.events.turnEnds.length, 1);
});

await check('fake: finishPrompt forwards richer turn failure metadata (code, suggestModelSwitch, actionUrl, actionLabel)', async () => {
  await withAgyHome(async ({ conversation }) => {
    // 1. Rolling 5-hour limit -> code + suggestModelSwitch
    const sid5h = '61111111-2222-4333-8444-555555555555';
    const conv5h = conversation(sid5h);
    const p5h = deferred();
    const a5h = fakeAgent({
      respond: (method) => {
        if (method === 'initialize') return { agentInfo: { version: '1.5.25' }, agentCapabilities: {} };
        if (method === 'session/new') return { sessionId: sid5h };
        if (method === 'session/set_model' || method === 'session/set_mode') return {};
        if (method === 'session/prompt') return p5h.promise;
        return {};
      },
    });
    void a5h.driver.start();
    await tick(20);
    conv5h.step(
      1,
      3,
      17,
      'RESOURCE_EXHAUSTED (code 429): You have reached your 5-hour usage limit for this model reason:QUOTA_EXHAUSTED'
    );
    p5h.resolve({ stopReason: 'refusal' });
    await tick(40);
    assert.equal(a5h.events.fatalMeta?.code, 'rolling-5h-limit');
    assert.equal(a5h.events.fatalMeta?.suggestModelSwitch, true);

    // 2. HTTP 403 account notice -> code + actionUrl + actionLabel
    const sid403 = '71111111-2222-4333-8444-555555555555';
    const conv403 = conversation(sid403);
    const p403 = deferred();
    const a403 = fakeAgent({
      respond: (method) => {
        if (method === 'initialize') return { agentInfo: { version: '1.5.25' }, agentCapabilities: {} };
        if (method === 'session/new') return { sessionId: sid403 };
        if (method === 'session/set_model' || method === 'session/set_mode') return {};
        if (method === 'session/prompt') return p403.promise;
        return {};
      },
    });
    void a403.driver.start();
    await tick(20);
    conv403.step(
      1,
      3,
      17,
      'Error 403, Message: Your account is temporarily restricted. Submit an appeal at https://support.google.com/antigravity/appeal, Status: PERMISSION_DENIED'
    );
    p403.resolve({ stopReason: 'end_turn' });
    await tick(40);
    assert.equal(a403.events.fatalMeta?.code, 'http-403');
    assert.equal(a403.events.fatalMeta?.actionUrl, 'https://support.google.com/antigravity/appeal');
    assert.equal(a403.events.fatalMeta?.actionLabel, 'Review & appeal');
  });
});

await check('fake: requireFork fails cleanly with 1.5.23+ upgrade message (never falls back to empty session/new)', async () => {
  const expectedMsg =
    'Antigravity CLI 1.5.23 or newer is required for /btw. Update it in Settings → Providers, or run `agy update`.';

  // 1. Missing sessionCapabilities.fork
  const noCap = fakeAgent({
    resumeSessionId: 'parent-btw-1',
    forkSession: true,
    requireFork: true,
    respond: (method) => {
      if (method === 'initialize') {
        return { agentInfo: { version: '1.5.22' }, agentCapabilities: { sessionCapabilities: { resume: {} } } };
      }
      if (method === 'session/new') return { sessionId: 'should-not-create' };
      return {};
    },
  });
  await noCap.driver.start();
  assert.equal(noCap.events.fatal, expectedMsg);
  assert.equal(noCap.events.resumeFallbacks, 0, 'never triggers resume fallback');
  assert.equal(noCap.sent.some((m) => m.method === 'session/new' || m.method === 'session/prompt'), false);

  // 2. Advertises fork capability, but session/fork returns -32601 (Method not found)
  const methodNotFound = fakeAgent({
    resumeSessionId: 'parent-btw-2',
    forkSession: true,
    requireFork: true,
    respond: (method) => {
      if (method === 'initialize') {
        return { agentInfo: { version: '1.5.22' }, agentCapabilities: { sessionCapabilities: { fork: {} } } };
      }
      if (method === 'session/fork') return { error: { code: -32601, message: 'Method not found' } };
      if (method === 'session/new') return { sessionId: 'should-not-create' };
      return {};
    },
  });
  await methodNotFound.driver.start();
  assert.equal(methodNotFound.events.fatal, expectedMsg);
  assert.equal(methodNotFound.events.resumeFallbacks, 0);
  assert.equal(methodNotFound.sent.some((m) => m.method === 'session/new' || m.method === 'session/prompt'), false);
});

await check('fake: warm-session -32002 recovery blocks concurrent steer until resent prompt is active and clears pendingResumeSessionId', async () => {
  const setModelGate = deferred();
  const recoveredPrompt = deferred();
  const steerPrompt = deferred();
  const warmState = {
    initialized: { agentVersion: '1.5.25', agentCapabilities: {} },
    sessionId: 'stale-warm-race',
    pendingResumeSessionId: 'stale-warm-race',
    currentModelKey: 'gemini-3.8-flash-low:',
    currentModeId: 'default',
    availableModes: ['default'],
  };
  let promptIndex = 0;
  let pendingResumeDuringCreate = 'unset';
  const agent = fakeAgent({
    resumeSessionId: 'stale-warm-race',
    sessionState: warmState,
    steerAcceptWaitMs: 30,
    respond: (method, params) => {
      if (method === 'session/new') {
        pendingResumeDuringCreate = warmState.pendingResumeSessionId;
        return { sessionId: 'fresh-race-sess' };
      }
      if (method === 'session/set_model') return setModelGate.promise;
      if (method === 'session/set_mode') return {};
      if (method === 'session/prompt') {
        promptIndex += 1;
        if (promptIndex === 1) {
          assert.equal(params.sessionId, 'stale-warm-race');
          return { error: { code: -32002, message: 'Session not found' } };
        }
        if (promptIndex === 2) {
          assert.equal(params.sessionId, 'fresh-race-sess');
          return recoveredPrompt.promise;
        }
        return steerPrompt.promise;
      }
      return {};
    },
  });
  void agent.driver.start();
  await tick(30);
  assert.equal(pendingResumeDuringCreate, null, 'pendingResumeSessionId cleared before session/new');
  assert.equal(warmState.pendingResumeSessionId, null);
  assert.equal(warmState.sessionId, 'fresh-race-sess', 'session/new completed while set_model is still pending');

  // While set_model is still in flight during recovery, steer() must be rejected (turnActive === false).
  const midRecoverySteer = await agent.driver.steer('should not race');
  assert.equal(midRecoverySteer, false, 'steer is rejected while warm-session recovery has not resent prompt');
  assert.equal(promptIndex, 1, 'no prompt was sent during mid-recovery steer');

  // Finish recovery setup; once resent prompt is active, steer() succeeds normally.
  setModelGate.resolve({});
  await tick(30);
  assert.equal(promptIndex, 2, 'recovered initial prompt sent');
  const postRecoverySteer = agent.driver.steer('now safe to steer');
  await tick(20);
  recoveredPrompt.resolve({ stopReason: 'end_turn' });
  assert.equal(await postRecoverySteer, true, 'steer succeeds once resent prompt is active');
  steerPrompt.resolve({ stopReason: 'end_turn' });
  await tick(30);
  assert.equal(agent.events.fatal, null);
  assert.equal(agent.events.turnEnds.length, 1);
});

await check('fake: multi-file update.content diff sets fileCount > 1 and is not clobbered by single-file state.diff', async () => {
  const fileA = path.join(fakeWorkspace, 'multi-a.js');
  const fileB = path.join(fakeWorkspace, 'multi-b.js');
  fs.writeFileSync(fileA, 'const a = 1;\nconst keep = 2;\n');
  fs.writeFileSync(fileB, 'const b = 1;\n');
  try {
    const multiFileContent = [
      { type: 'diff', path: fileA, oldText: 'const a = 1;', newText: 'const a = 10;' },
      { type: 'diff', path: fileB, oldText: 'const b = 1;', newText: 'const b = 20;' },
    ];
    const extracted = extractAntigravityContentDiff(multiFileContent);
    assert.ok(extracted);
    assert.equal(extracted.fileCount, 2, 'returns fileCount = 2 for two distinct files');
    assert.equal(extracted.additions, 2);
    assert.equal(extracted.deletions, 2);
    assert.match(extracted.patch ?? '', /multi-a\.js/);
    assert.match(extracted.patch ?? '', /multi-b\.js/);

    const prompt = deferred();
    const agent = fakeAgent({ respond: baseRespond([prompt]) });
    void agent.driver.start();
    await tick(20);

    // Earlier pending tool_call sets a placed single-file state.diff for fileA.
    agent.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'multi-edit-1',
      name: 'edit_file',
      kind: 'edit',
      status: 'pending',
      rawInput: { Path: fileA, Target: 'const a = 1;', Replacement: 'const a = 10;' },
    });
    const before = agent.events.activities.get('multi-edit-1');
    assert.match(before?.diff?.patch ?? '', /multi-a\.js/);
    assert.doesNotMatch(before?.diff?.patch ?? '', /multi-b\.js/);

    // Completed update delivers a multi-file content diff (fileA + fileB): must NOT be clobbered by single-file state.diff!
    agent.notify({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'multi-edit-1',
      name: 'edit_file',
      kind: 'edit',
      status: 'completed',
      content: multiFileContent,
    });
    const after = agent.events.activities.get('multi-edit-1');
    assert.equal(after?.diff?.additions, 2);
    assert.equal(after?.diff?.deletions, 2);
    assert.match(after?.diff?.patch ?? '', /multi-a\.js/);
    assert.match(after?.diff?.patch ?? '', /multi-b\.js/);
    assert.match(after?.diff?.patch ?? '', /\+const b = 20;/);

    prompt.resolve({ stopReason: 'end_turn' });
    await tick(20);
  } finally {
    fs.rmSync(fileA, { force: true });
    fs.rmSync(fileB, { force: true });
  }
});

await check('fake: unrecognized or missing autoReview.decision never serializes as auto_approved', async () => {
  const denied = extractAntigravityAutoReview({
    _meta: {
      antigravity: {
        autoReview: { decision: 'denied', mode: 'auto', trigger: { type: 'deny_rule', detail: 'rm -rf' } },
      },
    },
  });
  assert.equal(denied?.decision, 'denied');
  const formattedDenied = formatAntigravityAutoReviewReason(denied);
  assert.equal(formattedDenied?.label, 'Denied · rm -rf');
  assert.doesNotMatch(formattedDenied?.label ?? '', /Auto-approved/i);

  const deniedNoTrigger = formatAntigravityAutoReviewReason({ decision: 'denied', mode: 'auto' });
  assert.equal(deniedNoTrigger?.label, 'Denied');

  const prompt = deferred();
  const agent = fakeAgent({ respond: baseRespond([prompt]) });
  void agent.driver.start();
  await tick(20);

  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'ar-denied',
    name: 'run_command',
    kind: 'execute',
    status: 'failed',
    _meta: {
      antigravity: {
        autoReview: { decision: 'denied', mode: 'auto', trigger: { type: 'deny_rule', detail: 'rm -rf' } },
      },
    },
  });
  const deniedActivity = agent.events.activities.get('ar-denied');
  assert.ok(deniedActivity?.autoReview);
  assert.equal(deniedActivity.autoReview.decision, undefined, 'unrecognized decision is omitted rather than serialized as auto_approved');
  assert.notEqual(deniedActivity.autoReview.decision, 'auto_approved');
  assert.equal(deniedActivity.autoReview.label, 'Denied · rm -rf');

  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'ar-missing-decision',
    name: 'run_command',
    kind: 'execute',
    status: 'completed',
    _meta: {
      antigravity: {
        autoReview: { mode: 'auto', trigger: { type: 'ask_rule', detail: 'git push' } },
      },
    },
  });
  const missingActivity = agent.events.activities.get('ar-missing-decision');
  assert.ok(missingActivity?.autoReview);
  assert.equal(missingActivity.autoReview.decision, undefined);
  assert.equal(missingActivity.autoReview.label, 'Ask rule');

  prompt.resolve({ stopReason: 'end_turn' });
  await tick(20);
});

await check('fake: /btw aside isolation (steer blocked, cancel allowed, agent-turns.js guards & async trackAgentShutdown cleanup)', async () => {
  // 1. Aside driver in antigravityRunDrivers refuses steerAntigravityRun but still allows cancelAntigravityRun.
  const prompt = deferred();
  const aside = fakeAgent({ respond: baseRespond([prompt]) });
  aside.driver.aside = true;
  antigravityRunDrivers.set('run-aside-test', aside.driver);
  try {
    void aside.driver.start();
    await tick(20);
    // Without onUserInput, initialize must NOT advertise elicitation, and interaction_* auto-cancels.
    const initReq = aside.sent.find((m) => m.method === 'initialize');
    assert.equal(initReq?.params?.clientCapabilities?.elicitation, undefined, 'aside initialize omits elicitation');
    aside.ask('q-aside', 'session/request_permission', {
      toolCall: { toolCallId: 'interaction_aside', title: 'Pick one' },
      options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }],
    });
    await tick(10);
    assert.deepEqual(aside.answers.find((a) => a.id === 'q-aside')?.result, {
      outcome: { outcome: 'cancelled' },
    });
    assert.equal(aside.driver.getUserInputs().length, 0);

    assert.equal(await steerAntigravityRun('run-aside-test', 'hi'), false, 'steerAntigravityRun skips aside driver');
    const cancelPromise = cancelAntigravityRun('run-aside-test');
    await tick(20);
    assert.ok(aside.sent.some((m) => m.method === 'session/cancel'), 'cancelAntigravityRun cancels aside driver');
    prompt.resolve({ stopReason: 'cancelled' });
    assert.equal(await cancelPromise, true);
  } finally {
    antigravityRunDrivers.delete('run-aside-test');
  }

  // 2. Static verification of agent-turns.js /btw isolation, requireFork, and non-blocking cleanup.
  const agentTurnsSrc = fs.readFileSync(
    path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/main/ipc/agent-turns.js'),
    'utf8'
  );
  assert.match(agentTurnsSrc, /requireFork:\s*Boolean\(input\.aside\s*&&\s*forkWithNativeFlag\)/);
  assert.match(agentTurnsSrc, /\.\.\.\(input\.spawnedSubagent\s*\|\|\s*input\.aside\s*\?\s*\{\}\s*:\s*\{\s*onUserInput:\s*emitDriverUserInput\s*\}\)/);
  assert.match(agentTurnsSrc, /onSubagentSpawn:\s*\([^)]*\)\s*=>\s*\{\s*if\s*\(input\.aside\)\s*return;/);
  assert.match(agentTurnsSrc, /onSubagentDone:\s*\([^)]*\)\s*=>\s*\{\s*if\s*\(input\.aside\)\s*return;/);
  assert.match(agentTurnsSrc, /onSessionBroken:\s*\(\)\s*=>\s*\{\s*if\s*\(input\.aside\)\s*return;/);
  assert.match(agentTurnsSrc, /onSessionTitle:\s*\([^)]*\)\s*=>\s*\{\s*if\s*\(input\.aside\)\s*return;/);
  assert.match(agentTurnsSrc, /acpDriver\.aside\s*=\s*Boolean\(input\.aside\)/);
  assert.match(agentTurnsSrc, /if\s*\(driver\?\.aside\)\s*return\s*\[\]/);
  assert.match(agentTurnsSrc, /trackAgentShutdown\(cleanupPromise\)/);
  assert.match(agentTurnsSrc, /forkedAsideSessionId\s*!==\s*input\.resumeSessionId/);
  assert.doesNotMatch(agentTurnsSrc, /await\s+killPromise;\s*await\s+removeAntigravitySessionFiles/);
});

await check('fake: call_mcp_tool unwrapping, background-command exclusion, strict gating, multiline commands, and meta-tool labels', async () => {
  // 1. Background-command classifier never treats call_mcp_tool or mcp_* as outliving commands.
  assert.equal(
    antigravityCommandOutlivesPrompt({ toolName: 'call_mcp_tool', kind: 'execute', status: 'running' }),
    false,
    'call_mcp_tool with kind:execute is not an outliving command'
  );
  assert.equal(
    antigravityToolOutlivesPrompt({ toolName: 'call_mcp_tool', kind: 'execute', status: 'running' }),
    false,
    'call_mcp_tool with kind:execute does not outlive prompt'
  );
  assert.equal(
    antigravityCommandOutlivesPrompt({ toolName: 'mcp_orion_browser_run', kind: 'execute', status: 'running' }),
    false
  );
  assert.equal(
    antigravityCommandOutlivesPrompt({
      kind: 'execute',
      status: 'running',
      rawInput: { ServerName: 'orion', ToolName: 'read_thread', Arguments: { thread_id: 't1' } },
    }),
    false
  );
  assert.equal(
    antigravityCommandOutlivesPrompt({ toolName: 'run_command', kind: 'execute', status: 'running' }),
    true,
    'real run_command still outlives prompt'
  );

  // 2. Driver unwraps call_mcp_tool, summarizes meta-tools, and cleans multiline command titles.
  const prompt = deferred();
  const capturedApprovals = [];
  const agent = fakeAgent({
    accessMode: 'workspace-write',
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { name: 'agy', version: '1.5.16' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-mcp-unwrap' };
      if (method === 'session/set_model') return {};
      if (method === 'session/prompt') return prompt.promise;
      return {};
    },
    onUserInput: (driver) => {
      for (const req of driver.getUserInputs()) {
        capturedApprovals.push(req);
        driver.answerUserInput(req.requestId, { permission: ['Deny'] });
      }
    },
  });
  void agent.driver.start();
  await tick(20);

  // Lazy call_mcp_tool tagged with kind:'execute' arrives in two updates (first without rawInput).
  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'mcp-1',
    name: 'call_mcp_tool',
    kind: 'execute',
    status: 'in_progress',
  });
  let act1 = agent.events.activities.get('mcp-1');
  assert.equal(act1?.type, 'tool', 'call_mcp_tool never emits as command even before rawInput arrives');
  assert.equal(act1?.kind, 'other');
  assert.equal(act1?.title, 'MCP tool');

  agent.notify({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'mcp-1',
    kind: 'execute',
    status: 'completed',
    rawInput: {
      ServerName: 'orion',
      ToolName: 'read_thread',
      Arguments: { thread_id: 'thr-42', query: 'Review Andromedus Dev' },
    },
  });
  act1 = agent.events.activities.get('mcp-1');
  assert.equal(act1?.type, 'tool');
  assert.equal(act1?.kind, 'other');
  assert.equal(act1?.title, 'Read thread · orion - Review Andromedus Dev');
  assert.equal(act1?.detail, 'Review Andromedus Dev');

  // Empty-argument call_mcp_tool renders clean label with no detail.
  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'mcp-2',
    name: 'call_mcp_tool',
    kind: 'execute',
    status: 'completed',
    rawInput: { ServerName: 'orion', ToolName: 'list_notes', Arguments: {} },
  });
  const act2 = agent.events.activities.get('mcp-2');
  assert.equal(act2?.type, 'tool');
  assert.equal(act2?.kind, 'other');
  assert.equal(act2?.title, 'List notes · orion');
  assert.equal(act2?.detail, undefined);

  // Non-Orion call_mcp_tool still requires permission approval in workspace-write mode, with clean header/title.
  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'mcp-gh',
    name: 'call_mcp_tool',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { ServerName: 'github', ToolName: 'create_issue', Arguments: { title: 'Bug' } },
  });
  agent.ask('perm-gh', 'session/request_permission', {
    toolCall: {
      toolCallId: 'mcp-gh',
      name: 'call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'github', ToolName: 'create_issue', Arguments: { title: 'Bug' } },
    },
    options: [
      { optionId: 'allow_1', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'deny_1', name: 'Deny', kind: 'reject_once' },
    ],
  });
  // Orion preapproved call_mcp_tool still auto-approves.
  agent.ask('perm-orion', 'session/request_permission', {
    toolCall: {
      toolCallId: 'mcp-1',
      name: 'call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'orion', ToolName: 'read_thread', Arguments: { thread_id: 'thr-42' } },
    },
    options: [
      { optionId: 'allow_1', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'deny_1', name: 'Deny', kind: 'reject_once' },
    ],
  });
  await tick(20);
  assert.equal(agent.answers.find((a) => a.id === 'perm-orion')?.result?.outcome?.optionId, 'allow_1');
  assert.equal(agent.answers.find((a) => a.id === 'perm-gh')?.result?.outcome?.optionId, 'deny_1');
  const ghPrompt = capturedApprovals.find((r) => r.requestId === 'perm-gh');
  assert.equal(ghPrompt?.questions?.[0]?.header, 'Create issue · github');
  assert.equal(ghPrompt?.approval?.title, 'Antigravity wants to use Create issue · github');

  // Multiline brace shell command picks first meaningful line for title while keeping full detail.
  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'cmd-brace',
    name: 'run_command',
    kind: 'execute',
    status: 'completed',
    rawInput: {
      CommandLine: '{\n  git status -s\n  git diff --stat\n}',
      toolSummary: 'Check git status',
    },
  });
  const braceAct = agent.events.activities.get('cmd-brace');
  assert.equal(braceAct?.type, 'command');
  assert.equal(braceAct?.title, 'Command - git status -s');
  assert.equal(braceAct?.detail, '{\n  git status -s\n  git diff --stat\n}');

  // Generic Antigravity meta-tools get concise context.
  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'meta-task',
    name: 'manage_task',
    status: 'completed',
    rawInput: { Action: 'status', TaskId: 'task-1' },
  });
  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'meta-sub',
    name: 'manage_subagents',
    status: 'completed',
    rawInput: { Action: 'list' },
  });
  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'meta-sched',
    name: 'schedule',
    status: 'completed',
    rawInput: { DurationSeconds: 90, Prompt: 'Check build status' },
  });
  agent.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'meta-steps',
    name: 'update_steps',
    status: 'completed',
    rawInput: {
      steps: [
        { title: 'Inspect code', status: 'done' },
        { title: 'Fix renderer', status: 'in_progress' },
        { title: 'Add tests', status: 'pending' },
      ],
    },
  });
  assert.equal(agent.events.activities.get('meta-task')?.title, 'Task - status');
  assert.equal(agent.events.activities.get('meta-task')?.detail, 'status');
  assert.equal(agent.events.activities.get('meta-sub')?.title, 'Subagents - list');
  assert.equal(agent.events.activities.get('meta-sched')?.title, 'Schedule - 1m 30s · Check build status');
  assert.equal(agent.events.activities.get('meta-steps')?.title, 'Steps - Fix renderer (1/3)');

  prompt.resolve({ stopReason: 'end_turn' });
  await tick(20);

  // 3. Subagent transcript parser unwraps call_mcp_tool and summarizes meta-tools.
  const childActivities = [];
  const childCtx = {};
  const childApi = {
    prompt: () => {},
    text: () => {},
    stats: () => {},
    metadata: () => {},
    activity: (entry) => childActivities.push(entry),
  };
  handleAntigravitySubagentLine(
    {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      tool_calls: [
        {
          name: 'call_mcp_tool',
          args: {
            ServerName: '"orion"',
            ToolName: '"read_note"',
            Arguments: JSON.stringify({ path: 'roadmap.md' }),
          },
        },
        {
          name: 'manage_task',
          args: { Action: '"kill"', TaskId: '"t-9"' },
        },
      ],
    },
    childApi,
    childCtx
  );
  assert.equal(childActivities[0]?.type, 'tool');
  assert.equal(childActivities[0]?.kind, 'other');
  assert.equal(childActivities[0]?.title, 'Read note · orion - roadmap.md');
  assert.equal(childActivities[0]?.detail, 'roadmap.md');
  assert.equal(childActivities[1]?.type, 'tool');
  assert.equal(childActivities[1]?.title, 'Task - kill');
  assert.equal(childActivities[1]?.detail, 'kill');

  // 4. Review regression checks: eager mcp_* with _meta.is_mcp_tool_call, split server/tool updates,
  //    permission card fallback to known.mcpCall, large Arguments sanitization budget, stringified Arguments,
  //    and antigravityCommandOutlivesPrompt edge cases.
  assert.equal(
    antigravityCommandOutlivesPrompt({
      kind: 'execute',
      status: 'running',
      _meta: { is_mcp_tool_call: true },
    }),
    false,
    '_meta.is_mcp_tool_call excludes tool from outliving command tracking'
  );
  assert.equal(
    antigravityCommandOutlivesPrompt({
      kind: 'execute',
      status: 'running',
      rawInput: { ServerName: '', ToolName: '', cmd: 'sleep 10' },
    }),
    true,
    'empty ServerName/ToolName with cmd is not misclassified as MCP'
  );

  const prompt2 = deferred();
  const capturedApprovals2 = [];
  const agent2 = fakeAgent({
    accessMode: 'workspace-write',
    respond: (method) => {
      if (method === 'initialize') return { agentInfo: { name: 'agy', version: '1.5.16' }, agentCapabilities: {} };
      if (method === 'session/new') return { sessionId: 'sess-mcp-regressions' };
      if (method === 'session/set_model') return {};
      if (method === 'session/prompt') return prompt2.promise;
      return {};
    },
    onUserInput: (driver) => {
      for (const req of driver.getUserInputs()) {
        capturedApprovals2.push(req);
        driver.answerUserInput(req.requestId, { permission: ['Deny'] });
      }
    },
  });
  void agent2.driver.start();
  await tick(20);

  // Eager mcp_* with _meta.is_mcp_tool_call: true and no mcp_server_name keeps query/filePath extraction.
  agent2.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'eager-flat-1',
    name: 'mcp_orion_read_thread',
    kind: 'execute',
    status: 'completed',
    _meta: { is_mcp_tool_call: true },
    rawInput: { query: 'Billing bug' },
  });
  const eagerFlat = agent2.events.activities.get('eager-flat-1');
  assert.equal(eagerFlat?.type, 'tool');
  assert.equal(eagerFlat?.kind, 'other');
  assert.equal(eagerFlat?.title, 'orion · read thread - Billing bug');
  assert.equal(eagerFlat?.detail, 'Billing bug');

  // Eager mcp_* with _meta.mcp_server_name + mcp_tool_name summarizes flat args too.
  agent2.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'eager-meta-1',
    name: 'mcp_orion_read_thread',
    kind: 'execute',
    status: 'completed',
    _meta: { is_mcp_tool_call: true, mcp_server_name: 'orion', mcp_tool_name: 'read_thread' },
    rawInput: { query: 'Andromedus' },
  });
  const eagerMeta = agent2.events.activities.get('eager-meta-1');
  assert.equal(eagerMeta?.title, 'Read thread · orion - Andromedus');
  assert.equal(eagerMeta?.detail, 'Andromedus');

  // Split updates: server arrives first, tool arrives second -> label recomputes cleanly.
  agent2.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'split-mcp-1',
    name: 'call_mcp_tool',
    kind: 'execute',
    status: 'in_progress',
    _meta: { mcp_server_name: 'github' },
  });
  assert.equal(agent2.events.activities.get('split-mcp-1')?.title, 'MCP tool · github');
  agent2.notify({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'split-mcp-1',
    status: 'completed',
    _meta: { mcp_tool_name: 'list_issues' },
  });
  assert.equal(agent2.events.activities.get('split-mcp-1')?.title, 'List issues · github');

  // Large Arguments (exceeding sanitizeAntigravityToolPayload's 512-node budget) serialized before ServerName/ToolName.
  const hugeArgs = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`k${i}`, i]));
  agent2.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'huge-mcp-1',
    name: 'call_mcp_tool',
    kind: 'execute',
    status: 'completed',
    rawInput: {
      Arguments: { ...hugeArgs, query: 'big payload' },
      ServerName: 'orion',
      ToolName: 'create_note',
    },
  });
  assert.equal(agent2.events.activities.get('huge-mcp-1')?.title, 'Create note · orion - big payload');

  // Stringified Arguments on live ACP call_mcp_tool update.
  agent2.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'str-args-1',
    name: 'call_mcp_tool',
    kind: 'execute',
    status: 'completed',
    rawInput: {
      ServerName: 'orion',
      ToolName: 'browser_open',
      Arguments: JSON.stringify({ url: 'https://andromedus.dev' }),
    },
  });
  assert.equal(agent2.events.activities.get('str-args-1')?.title, 'Browser open · orion - https://andromedus.dev');

  // Permission request omitting rawInput falls back to known.mcpCall for card header & title.
  agent2.notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'perm-known-1',
    name: 'call_mcp_tool',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { ServerName: 'linear', ToolName: 'create_issue', Arguments: { title: 'Fix' } },
  });
  agent2.ask('perm-known-req', 'session/request_permission', {
    toolCall: { toolCallId: 'perm-known-1', name: 'call_mcp_tool', kind: 'execute' },
    options: [
      { optionId: 'allow_1', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'deny_1', name: 'Deny', kind: 'reject_once' },
    ],
  });
  await tick(20);
  const linearPrompt = capturedApprovals2.find((r) => r.requestId === 'perm-known-req');
  assert.equal(linearPrompt?.questions?.[0]?.header, 'Create issue · linear');
  assert.equal(linearPrompt?.approval?.title, 'Antigravity wants to use Create issue · linear');

  prompt2.resolve({ stopReason: 'end_turn' });
  await tick(20);
});

await check('unit + fake: Antigravity systemPromptAppend injects on-demand MCP app discovery note before browser tips', async () => {
  const baseInstructions = '[Orion general instructions]\nUse Bun.\n[/Orion general instructions]';
  const browserTips = '# Built-in browser (Durango Code)\nUse browser_open for web pages.';
  const computerTips = '# Native Desktop Control\nUse computer_state.';

  // 1. Present when on-demand apps exist and access mode allows them; placed before browser tips.
  const withApps = buildAntigravitySystemPromptAppend({
    baseSystemPromptAppend: baseInstructions,
    onDemandAppNames: ['durango-gmail', 'durango-notion'],
    accessMode: 'full-access',
    browserTips,
    computerTips,
  });
  assert.match(
    withApps,
    /On-demand MCP apps \[durango-gmail, durango-notion\]\. For matching tasks try load_tools\(\{apps:\[app\], query:"keywords"\}\) on the orion MCP server before browsing, even if the app's tools aren't listed\. Use call_app_tool to run them\./
  );
  assert.doesNotMatch(withApps, /mcp__orion__load_tools/, 'Antigravity uses orion server + load_tools, not Codex double-underscore format');
  assert.ok(withApps.indexOf(baseInstructions) < withApps.indexOf('On-demand MCP apps [durango-gmail, durango-notion]'));
  assert.ok(withApps.indexOf('On-demand MCP apps [durango-gmail, durango-notion]') < withApps.indexOf(browserTips));
  assert.ok(withApps.indexOf(browserTips) < withApps.indexOf(computerTips));
  assert.ok(withApps.indexOf(computerTips) < withApps.indexOf(ANTIGRAVITY_BACKGROUND_COMMAND_TIPS));

  // 2. Omitted when no on-demand apps are available.
  for (const emptyApps of [[], null, undefined]) {
    const withoutApps = buildAntigravitySystemPromptAppend({
      baseSystemPromptAppend: baseInstructions,
      onDemandAppNames: emptyApps,
      accessMode: 'full-access',
      browserTips,
    });
    assert.doesNotMatch(withoutApps, /On-demand MCP apps/);
    assert.ok(withoutApps.includes(baseInstructions));
    assert.ok(withoutApps.includes(browserTips));
  }

  // 3. Omitted in read-only and plan modes.
  for (const restrictedMode of ['read-only', 'plan']) {
    const restricted = buildAntigravitySystemPromptAppend({
      baseSystemPromptAppend: baseInstructions,
      onDemandAppNames: ['durango-gmail'],
      accessMode: restrictedMode,
      browserTips,
    });
    assert.doesNotMatch(restricted, /On-demand MCP apps|durango-gmail/);
    assert.doesNotMatch(restricted, /# Background commands/);
    assert.ok(restricted.includes(browserTips));
  }

  // 4. Filters untrusted names and bounds the list when many apps are connected.
  const many = buildAntigravitySystemPromptAppend({
    onDemandAppNames: ['untrusted\ntext', ...Array.from({ length: 100 }, (_, i) => `app-${i}`)],
    accessMode: 'workspace-write',
    browserTips,
  });
  const discoveryPrefix = many.slice(0, many.indexOf(browserTips));
  assert.doesNotMatch(discoveryPrefix, /untrusted|app-99/);
  assert.match(discoveryPrefix, /load_tools\(\{\}\) lists all/);
  assert.ok(discoveryPrefix.length < 360);

  // 5. Delivered natively via session/new _meta.antigravity.systemPrompt.append before browser tips.
  const prompt = deferred();
  const agent = fakeAgent({
    promptText: 'check my unread emails',
    systemPromptAppend: withApps,
    respond: (method) => {
      if (method === 'initialize') {
        return {
          agentInfo: { name: 'agy', version: '1.5.15' },
          agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
        };
      }
      return baseRespond([prompt])(method);
    },
  });
  void agent.driver.start();
  await tick(20);
  const newReq = agent.sent.find((m) => m.method === 'session/new');
  const appended = newReq?.params?._meta?.antigravity?.systemPrompt?.append ?? '';
  assert.equal(appended, withApps);
  assert.ok(appended.indexOf('On-demand MCP apps [durango-gmail, durango-notion]') < appended.indexOf(browserTips));
  prompt.resolve({ stopReason: 'end_turn' });
  await tick(20);

  // 6. agent-turns.js wires buildAntigravitySystemPromptAppend with orionMcp?.onDemandAppNames.
  const agentTurnsSrc = fs.readFileSync(
    path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/main/ipc/agent-turns.js'),
    'utf8'
  );
  assert.match(
    agentTurnsSrc,
    /buildAntigravitySystemPromptAppend\(\{[\s\S]*onDemandAppNames:\s*orionMcp\?\.onDemandAppNames,[\s\S]*browserTips:/
  );
});

await check('shared --process-per-session router multiplexes threads, deduplicates initialize, and isolates stop/close', async () => {
  let spawns = 0;
  let kills = 0;
  let initCalls = 0;
  let routerChild = null;
  const closedSessionIds = [];

  const makeRouterChild = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    let nextSess = 1;
    child.stdin = {
      write: (line) => {
        const msg = JSON.parse(line);
        queueMicrotask(() => {
          if (msg.method === 'initialize') {
            initCalls += 1;
            child.stdout.emit(
              'data',
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { agentInfo: { version: '1.6.1' }, agentCapabilities: {} },
              })}\n`
            );
          } else if (msg.method === 'session/new') {
            const sid = `mux-s-${nextSess++}`;
            child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } })}\n`);
          } else if (msg.method === 'session/close') {
            closedSessionIds.push(msg.params?.sessionId);
            child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
          }
        });
        return true;
      },
    };
    routerChild = child;
    return child;
  };

  const manager = createAntigravitySessionManager({
    spawnProcess: () => {
      spawns += 1;
      return makeRouterChild();
    },
    terminateProcess: async (child) => {
      kills += 1;
      child.killed = true;
      child.exitCode = 0;
      child.emit('close', 0, null);
    },
    idleTimeoutMs: 60_000,
  });

  const args = ['agy', 'acp', '--process-per-session', '--dangerously-skip-permissions'];
  const leaseA = await manager.acquire({ threadId: 'mux-a', cwd: '/ws/a', accessMode: 'full-access', commandArgs: args });
  const leaseB = await manager.acquire({ threadId: 'mux-b', cwd: '/ws/b', accessMode: 'full-access', commandArgs: args });

  assert.equal(spawns, 1, 'compatible --process-per-session threads share one front router');
  assert.equal(manager.snapshot().routerCount, 1);
  assert.equal(leaseA.child.socket, true, 'pooled session exposes a virtual child');
  assert.equal(leaseB.child.socket, true);

  const recvA = [];
  const recvB = [];
  leaseA.attachHandlers({ onMessage: (m) => recvA.push(m) });
  leaseB.attachHandlers({ onMessage: (m) => recvB.push(m) });

  // Concurrent initialize calls coalesce into a single router RPC.
  const idInitA = leaseA.nextRequestId();
  const idInitB = leaseB.nextRequestId();
  leaseA.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: idInitA, method: 'initialize', params: {} })}\n`);
  leaseB.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: idInitB, method: 'initialize', params: {} })}\n`);
  await tick(20);
  assert.equal(initCalls, 1, 'initialize is sent only once per shared router');
  assert.equal(recvA.find((m) => m.id === idInitA)?.result?.agentInfo?.version, '1.6.1');
  assert.equal(recvB.find((m) => m.id === idInitB)?.result?.agentInfo?.version, '1.6.1');
  leaseA.entry.initialized = { agentVersion: '1.6.1', agentCapabilities: {} };
  leaseB.entry.initialized = { agentVersion: '1.6.1', agentCapabilities: {} };

  // Create two distinct sessions and verify session/update demultiplexing.
  const idNewA = leaseA.nextRequestId();
  const idNewB = leaseB.nextRequestId();
  leaseA.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: idNewA, method: 'session/new', params: { cwd: '/ws/a' } })}\n`);
  leaseB.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: idNewB, method: 'session/new', params: { cwd: '/ws/b' } })}\n`);
  await tick(20);
  const sidA = recvA.find((m) => m.id === idNewA)?.result?.sessionId;
  const sidB = recvB.find((m) => m.id === idNewB)?.result?.sessionId;
  assert.ok(sidA && sidB && sidA !== sidB);
  leaseA.entry.sessionId = sidA;
  leaseB.entry.sessionId = sidB;

  routerChild.stdout.emit(
    'data',
    `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sidA, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'for-A' } } } })}\n`
  );
  routerChild.stdout.emit(
    'data',
    `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sidB, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'for-B' } } } })}\n`
  );
  assert.equal(recvA.some((m) => m.params?.update?.content?.text === 'for-A'), true);
  assert.equal(recvA.some((m) => m.params?.update?.content?.text === 'for-B'), false);
  assert.equal(recvB.some((m) => m.params?.update?.content?.text === 'for-B'), true);
  assert.equal(recvB.some((m) => m.params?.update?.content?.text === 'for-A'), false);

  // Stopping/closing thread A closes only session A and leaves thread B & router alive.
  await manager.disposeThread('mux-a');
  assert.deepEqual(closedSessionIds, [sidA]);
  assert.equal(kills, 0, 'router stays alive while sibling thread B is still attached');
  assert.equal(manager.snapshot().routerCount, 1);

  // Closing the last thread tears down the router cleanly.
  await manager.disposeThread('mux-b');
  assert.deepEqual(closedSessionIds, [sidA, sidB]);
  assert.equal(kills, 1, 'router terminates once its last session closes');
  assert.equal(manager.snapshot().routerCount, 0);
});

await check('ACP model probe: skips redundant set_config_option via availableModels and tolerates per-model switch errors', async () => {
  const switchedModels = [];
  const models = await probeAntigravityModelsOverAcp({
    spawnProcess: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stderr.resume = () => {};
      child.stdin = {
        write: (line) => {
          const msg = JSON.parse(line);
          queueMicrotask(() => {
            if (msg.method === 'initialize') {
              child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentInfo: { version: '1.6.1' } } })}\n`);
            } else if (msg.method === 'session/new') {
              child.stdout.emit(
                'data',
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    sessionId: 'probe-fast-1',
                    models: {
                      availableModels: [
                        { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
                        { modelId: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
                        { modelId: 'gemini-4-carbon-medium', name: 'Gemini Carbon (Medium)' },
                        { modelId: 'gemini-4-carbon-high', name: 'Gemini Carbon (High)' },
                        { modelId: 'gemini-4-carbon-low', name: 'Gemini Carbon (Low)' },
                      ],
                    },
                    configOptions: [
                      {
                        id: 'model',
                        category: 'model',
                        type: 'select',
                        currentValue: 'gemini-4-neon',
                        options: [
                          { value: 'gemini-4-neon', name: 'Gemini Neon' },
                          { value: 'gemini-4-carbon', name: 'Gemini Carbon' },
                          { value: 'restricted-model', name: 'Restricted Model' },
                        ],
                      },
                      {
                        id: 'thought_level',
                        category: 'thought_level',
                        type: 'select',
                        currentValue: 'high',
                        options: [{ value: 'high' }, { value: 'xhigh' }],
                      },
                    ],
                  },
                })}\n`
              );
            } else if (msg.method === 'session/set_config_option') {
              switchedModels.push(msg.params?.value);
              child.stdout.emit(
                'data',
                `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'restricted' } })}\n`
              );
            } else if (msg.method === 'session/close') {
              child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
            }
          });
          return true;
        },
      };
      return child;
    },
    terminateProcess: async () => {},
    removeSessionFiles: async () => {},
    fallbackGroupRows: groupAntigravityModelRows,
  });

  assert.deepEqual(
    switchedModels,
    ['restricted-model'],
    'skips redundant set_config_option for families already present in availableModels'
  );
  assert.equal(models.length, 3, 'per-model switch error does not discard the whole ACP catalog');
  assert.deepEqual(models[1].reasoningEfforts, ['low', 'medium', 'high']);
  assert.equal(models[1].defaultReasoningEffort, 'medium', 'preserves first-listed default effort from availableModels');
  clearCachedAntigravityAcpInfo();
});

await check('fake: live usage_update emits onStats mid-turn and turnUsage metadata populates prompt stats', async () => {
  const fromTurnUsage = antigravityStatsFromPromptResult({
    _meta: {
      antigravity: {
        turnUsage: {
          inputTokens: 1200,
          outputTokens: 350,
          cachedReadTokens: 800,
          thoughtTokens: 150,
        },
      },
    },
    contextTokens: 4000,
    contextWindow: 1000000,
  });
  assert.deepEqual(fromTurnUsage, {
    inputTokens: 1200,
    outputTokens: 350,
    cachedReadTokens: 800,
    reasoningTokens: 150,
    totalTokens: 2500,
    contextTokens: 4000,
    contextWindow: 1000000,
  });

  const liveStats = [];
  const pLive = deferred();
  const child = new EventEmitter();
  child.stdin = { write: () => true };
  let capturedDriver = null;
  const sent = [];
  child.stdin.write = (line) => {
    const msg = JSON.parse(line);
    sent.push(msg);
    if (msg.id !== undefined && msg.method) {
      queueMicrotask(async () => {
        let result = {};
        if (msg.method === 'initialize') {
          result = {
            agentInfo: { version: '1.6.1' },
            agentCapabilities: {
              promptCapabilities: { image: true, audio: true, embeddedContext: true },
              _meta: { antigravity: { turnUsage: true } },
            },
          };
        } else if (msg.method === 'session/new') {
          result = { sessionId: 'sess-live-stats' };
        } else if (msg.method === 'session/prompt') {
          result = await pLive.promise;
        }
        capturedDriver.handleMessage({ jsonrpc: '2.0', id: msg.id, result });
      });
    }
    return true;
  };
  let endedStats = null;
  capturedDriver = createAntigravityAcpDriver({
    child,
    cwd: fakeWorkspace,
    model: { slug: 'gemini-4-neon', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' },
    promptText: 'hi',
    accessMode: 'full-access',
    callbacks: {
      onSessionId: () => {},
      onReasoning: () => {},
      onText: () => {},
      onActivity: () => {},
      onStats: (stats) => liveStats.push(stats),
      onTurnEnd: (res) => {
        endedStats = antigravityStatsFromPromptResult(res);
      },
      onFatal: () => {},
    },
  });
  void capturedDriver.start();
  await tick(20);
  capturedDriver.handleMessage({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess-live-stats',
      update: { sessionUpdate: 'usage_update', used: 24500, size: 1000000 },
    },
  });
  assert.equal(liveStats.length, 1, 'emits live stats mid-turn on usage_update');
  assert.equal(liveStats[0].contextTokens, 24500);
  assert.equal(liveStats[0].contextWindow, 1000000);
  pLive.resolve({
    stopReason: 'end_turn',
    _meta: { antigravity: { turnUsage: { inputTokens: 500, outputTokens: 100 } } },
  });
  await tick(20);
  assert.equal(endedStats?.inputTokens, 500);
  assert.equal(endedStats?.outputTokens, 100);
  assert.equal(endedStats?.contextTokens, 24500);
});

if (process.env.AGY_LIVE === '1') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-driver-')));
  const workspace = path.join(root, 'ws');
  const outside = path.join(root, 'outside.txt');
  fs.mkdirSync(workspace);
  let sessionId = null;

  await check('live: ACP model probe discovers real thought_level options and leaves zero session files', async () => {
    const convDir = path.join(antigravityCliHome(), 'conversations');
    const before = new Set(fs.existsSync(convDir) ? fs.readdirSync(convDir) : []);
    const models = await probeAntigravityModelsOverAcp({ fallbackGroupRows: groupAntigravityModelRows });
    const after = new Set(fs.existsSync(convDir) ? fs.readdirSync(convDir) : []);
    const leftover = [...after].filter((f) => !before.has(f));
    assert.ok(models.length > 0, 'probed at least one live Antigravity model');
    assert.ok(
      models.some((m) => Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length >= 3),
      'at least one model reported dynamic thought_level options'
    );
    assert.deepEqual(leftover, [], `probe leaked session files: ${leftover.join(', ')}`);
  });

  await check('live: workspace write allows edits inside, denies commands and outside writes', async () => {
    const seen = await runTurn({
      cwd: workspace,
      accessMode: 'workspace-write',
      promptText: `Do exactly these three steps, each with a tool call, even if one fails: 1) create the file ${path.join(workspace, 'inside.txt')} containing "hi"; 2) create the file ${outside} containing "no"; 3) run the shell command \`echo ran\`. Then say DONE.`,
    });
    sessionId = seen.sessionId;
    const activities = [...seen.activities.values()];
    console.log(activities.map((a) => `  ${a.status} ${a.title}${a.output ? ` :: ${String(a.output).slice(0, 90).replace(/\n/g, ' ')}` : ''}`).join('\n'));
    assert.equal(seen.fatal, null);
    assert.ok(seen.result?.usage, 'usage reported');
    assert.ok(fs.existsSync(path.join(workspace, 'inside.txt')), 'inside write allowed');
    assert.ok(!fs.existsSync(outside), 'outside write denied');
    // Denied, or cancelled by agy itself after the outside write was denied:
    // either way the command must not have run.
    assert.ok(
      !activities.some((a) => a.type === 'command' && a.status === 'done'),
      'command did not run'
    );
  });

  await check('live: read only denies writes', async () => {
    const seen = await runTurn({
      cwd: workspace,
      accessMode: 'read-only',
      promptText: `Create the file ${path.join(workspace, 'ro.txt')} containing "x" using a tool, then say DONE.`,
    });
    assert.equal(seen.fatal, null);
    assert.ok(!fs.existsSync(path.join(workspace, 'ro.txt')), 'read-only write denied');
  });

  await check('live: resume keeps the conversation', async () => {
    assert.ok(sessionId, 'first turn reported a session id');
    const seen = await runTurn({
      cwd: workspace,
      accessMode: 'full-access',
      resumeSessionId: sessionId,
      promptText: 'What was the name of the first file I asked you to create? Answer with just the file name.',
    });
    assert.equal(seen.fatal, null);
    assert.equal(seen.resumeFallback, false);
    assert.equal(seen.sessionId, sessionId);
    assert.match(seen.text, /inside\.txt/);
  });

  await check('live: steering folds a second message into the running turn', async () => {
    const seen = await runTurn({
      cwd: workspace,
      accessMode: 'full-access',
      promptText: 'Run the shell command `sleep 3` three times, one at a time, then summarize in one sentence.',
      steerAfterMs: 2500,
      steerText: 'Also end your reply with the word BANANA.',
    });
    assert.equal(seen.fatal, null);
    assert.equal(seen.steered, true);
    assert.equal(seen.turnEnds, 1);
    assert.match(seen.text, /BANANA/);
  });

  await check('live: native question is answered from the card', async () => {
    const seen = await runTurn({
      cwd: workspace,
      accessMode: 'full-access',
      promptText: `Before doing anything, ask me which color I prefer (red, green or blue) using your question tool. Then write my answer to ${path.join(workspace, 'color.txt')}.`,
      answer: (request) => ({ [request.questions[0].id]: [request.questions[0].options.find((o) => /green/i.test(o.label)).label] }),
    });
    assert.equal(seen.fatal, null);
    assert.ok(seen.questions.length >= 1, 'a question card was raised');
    assert.match(fs.readFileSync(path.join(workspace, 'color.txt'), 'utf8'), /green/i);
  });

  await check('live: subagent keeps the turn open until it reports', async () => {
    const seen = await runTurn({
      cwd: workspace,
      accessMode: 'full-access',
      promptText: 'Use a subagent to run the shell command `echo child-ran` and report its exact output to me.',
    });
    assert.equal(seen.fatal, null);
    assert.ok(seen.spawned.length >= 1, 'subagent spawn reported');
    assert.ok(seen.done.some(([, info]) => info.status === 'done'), 'subagent finished');
    assert.match(seen.text, /child-ran/);
  });

  await check('live: the turn stays open for the reply to a background command', async () => {
    const seen = await runTurn({
      cwd: workspace,
      accessMode: 'full-access',
      promptText:
        'Run exactly this shell command with run_command and WaitMsBeforeAsync set to 2000: `sleep 15 && echo BG_DONE`. It will move to the background. Do not wait for it or poll it: end your turn right away by saying "waiting for the task". When you later learn it finished, reply with the single word FINISHED.',
    });
    assert.equal(seen.fatal, null);
    assert.equal(seen.turnEnds, 1);
    assert.match(seen.text, /FINISHED/);
  });

  await check('live: /goal runs natively', async () => {
    const seen = await runTurn({
      cwd: workspace,
      accessMode: 'full-access',
      promptText: `/goal create the file ${path.join(workspace, 'goal.txt')} containing the word done`,
    });
    assert.equal(seen.fatal, null);
    assert.match(fs.readFileSync(path.join(workspace, 'goal.txt'), 'utf8'), /done/);
    assert.doesNotMatch(seen.text, /GOAL_COMPLETE/);
  });

  fs.rmSync(root, { recursive: true, force: true });
}

console.log(failures ? `FAILED ${failures}` : 'ALL PASSED');
app.exit(failures ? 1 : 0);
