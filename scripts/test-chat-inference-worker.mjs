// Unit tests for "Durango Chat on this computer" (local subscription inference):
// - durango-client.js chat-inference endpoints
// - chat-inference-harnesses.js provider discovery, error mapping, prompt formatting,
//   and isolated CLI harness options (Claude, Codex, Antigravity, Grok, Muse)
// - chat-inference-worker.js opt-in gating, heartbeat, claim, throttled progress,
//   cancellation via progress & heartbeat, quota cooldown, and proactive offline beacon.
//
// Run: node --no-warnings scripts/test-chat-inference-worker.mjs

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createDurangoClient } from '../src/main/durango-client.js';
import {
  classifyChatInferenceError,
  createChatInferenceSessionStore,
  discoverChatInferenceProviders,
  formatIsolatedChatPrompt,
  normalizeModelSlugForProvider,
  runChatInferenceTurn,
  runIsolatedChatTurn,
} from '../src/main/chat-inference-harnesses.js';
import { createChatInferenceWorker } from '../src/main/chat-inference-worker.js';

const waitFor = async (predicate, timeoutMs = 2_000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
};

const createFakeRpcChild = (handler) => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    if (child.killed) return true;
    child.killed = true;
    setImmediate(() => {
      child.emit('exit', 0);
      child.emit('close', 0);
    });
    return true;
  };
  const send = (obj) => {
    child.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  let buf = '';
  child.stdin.on('data', (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      handler(msg, send, child);
    }
  });
  return child;
};

// 1. Provider discovery & auth/quota/cooldown/ToS reporting
{
  const models = [
    { id: 'codex:gpt-6.1-sol', slug: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', providerId: 'codex', efforts: ['low', 'high'], available: true },
    { id: 'claude:claude-opus-5-5', slug: 'claude-opus-5-5', label: 'Claude Opus 5.5', providerId: 'claude', efforts: ['medium', 'high'], available: true },
    { id: 'claude:claude-code-cli', slug: 'claude-code-cli', label: 'Claude Code CLI', providerId: 'claude', available: true },
    { id: 'antigravity:gemini-4-neon', slug: 'gemini-4-neon', label: 'Gemini 4 Neon', providerId: 'antigravity', efforts: ['high'], available: true },
    { id: 'grok:grok-4.6', slug: 'grok-4.6', label: 'Grok 4.6', providerId: 'grok', available: true },
    { id: 'muse:muse-wonder-1.0', slug: 'muse-wonder-1.0', label: 'Muse Wonder', providerId: 'muse', available: true },
  ];
  const now = 1_700_000_000_000;
  const providers = discoverChatInferenceProviders({
    models,
    allowedProviders: { codex: true, claude: true, antigravity: false, grok: true, muse: true },
    quotaHealth: { codex: 'ok', claude: 'low', antigravity: 'ok', grok: 'ok', muse: 'ok' },
    cooldowns: new Map([['grok', { until: now + 60_000, reason: '429 rate limit' }]]),
    limits: {
      codex: { at: now, live: true, value: { plan_type: 'pro', primary: { used_percent: 20 } } },
      claude: { status: 'ok', plan: 'Max', windows: [{ usedPercent: 90 }] },
      antigravity: { status: 'ok', windows: [] },
      grok: { status: 'unavailable', detail: 'Grok uses an API key here (XAI_API_KEY)' },
    },
    authHints: { muse: { authMode: 'subscription' } },
    now,
    forHeartbeat: true,
  });

  const byId = Object.fromEntries(providers.map((p) => [p.id, p]));
  assert.equal(byId.codex.available, true);
  assert.equal(byId.codex.authMode, 'subscription');
  assert.equal(byId.codex.planLabel, 'Pro');
  assert.equal(byId.codex.tosMode, 'official_cli_local');
  assert.equal(byId.codex.models.length, 1);
  assert.deepEqual(byId.codex.models[0], { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', reasoningEfforts: ['low', 'high'] });

  assert.equal(byId.claude.available, true);
  assert.equal(byId.claude.authMode, 'subscription');
  assert.equal(byId.claude.planLabel, 'Max');
  assert.equal(byId.claude.quotaHealth, 'low');
  // Pseudo-model claude-code-cli must be excluded.
  assert.deepEqual(byId.claude.models.map((m) => m.id), ['claude-opus-5-5']);

  // Disallowed provider is not available and does not advertise models on heartbeat.
  assert.equal(byId.antigravity.available, false);
  assert.deepEqual(byId.antigravity.models, []);

  // Cooldown overrides availability and marks quotaHealth exhausted.
  assert.equal(byId.grok.available, false);
  assert.equal(byId.grok.authMode, 'api_key');
  assert.equal(byId.grok.quotaHealth, 'exhausted');
  assert.equal(byId.grok.cooldownUntil, now + 60_000);

  assert.equal(byId.muse.available, true);
  assert.equal(byId.muse.authMode, 'subscription');
}

// 2. Error classification & prompt/model normalization
{
  assert.equal(classifyChatInferenceError('HTTP 429 RESOURCE_EXHAUSTED').errorCode, 'machine_quota_exhausted');
  assert.equal(classifyChatInferenceError('401 Unauthorized: not logged in').errorCode, 'machine_provider_disabled');
  assert.equal(classifyChatInferenceError('spawn codex ENOENT').errorCode, 'machine_provider_disabled');
  assert.equal(classifyChatInferenceError('turn timed out').errorCode, 'machine_timeout');
  assert.equal(classifyChatInferenceError('unexpected crash').errorCode, 'machine_execution_failed');
  assert.deepEqual(classifyChatInferenceError(null, { aborted: true }), {
    ok: false,
    cancelled: true,
    errorCode: 'machine_stopped',
    errorMessage: 'Turn was cancelled.',
  });

  assert.equal(normalizeModelSlugForProvider('claude', 'anthropic/claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(normalizeModelSlugForProvider('codex', 'openai/gpt-6.1-sol'), 'gpt-6.1-sol');
  assert.equal(normalizeModelSlugForProvider('muse', 'meta/muse-wonder'), 'muse-wonder-1.0');

  const formatted = formatIsolatedChatPrompt(
    [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello!' },
      { role: 'user', content: 'What is 2+2?' },
    ],
    { includeSystem: true }
  );
  assert.equal(formatted.systemPrompt, 'Be brief.');
  assert.ok(formatted.prompt.includes('<system_instructions>\nBe brief.\n</system_instructions>'));
  assert.ok(formatted.prompt.includes('User:\nHi'));
  assert.ok(formatted.prompt.includes('Assistant:\nHello!'));
  assert.ok(formatted.prompt.includes('What is 2+2?'));
}

// 3. Isolated Claude harness: verifies temp dir cleanup, zero tools/MCPs, streaming deltas
{
  let capturedOptions = null;
  const progressEvents = [];
  const result = await runIsolatedChatTurn({
    provider: 'claude',
    modelId: 'anthropic/claude-opus-5-5',
    reasoningEffort: 'high',
    messages: [
      { role: 'system', content: 'Answer concisely.' },
      { role: 'user', content: 'Say hi.' },
    ],
    onProgress: (p) => progressEvents.push({ ...p }),
    loadClaudeSdk: async () => ({
      query: ({ prompt, options }) => {
        capturedOptions = { prompt, options };
        assert.ok(fs.existsSync(options.cwd), 'temp cwd must exist during turn');
        return {
          close() {},
          async *[Symbol.asyncIterator]() {
            yield { type: 'stream_event', event: { delta: { type: 'thinking_delta', thinking: 'Thinking...' } } };
            yield { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Hello ' } } };
            yield { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'world!' } } };
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'Hello world!',
              usage: { input_tokens: 12, output_tokens: 5 },
            };
          },
        };
      },
    }),
    resolveClaudeBinary: async () => '/usr/local/bin/claude',
  });

  assert.equal(result.ok, true);
  assert.equal(result.text, 'Hello world!');
  assert.equal(result.reasoning, 'Thinking...');
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 5 });
  assert.deepEqual(capturedOptions.options.tools, []);
  assert.equal(capturedOptions.options.maxTurns, 1);
  assert.equal(capturedOptions.options.persistSession, false);
  assert.deepEqual(capturedOptions.options.settingSources, []);
  assert.deepEqual(capturedOptions.options.mcpServers, {});
  assert.equal(capturedOptions.options.includePartialMessages, true);
  assert.equal(capturedOptions.options.model, 'claude-opus-5-5');
  assert.equal(capturedOptions.options.effort, 'high');
  assert.equal(fs.existsSync(capturedOptions.options.cwd), false, 'temp cwd must be deleted in finally');
  const deny = await capturedOptions.options.canUseTool('Bash', { command: 'ls' });
  assert.equal(deny.behavior, 'deny');
  assert.ok(progressEvents.length >= 2);
}

// 4. Isolated Codex harness: verifies ephemeral, read-only, no web_search/mcp_servers, approval decline
{
  let threadStartParams = null;
  let approvalDecision = null;
  let spawnedCwd = null;
  const result = await runIsolatedChatTurn({
    provider: 'codex',
    modelId: 'openai/gpt-6.1-sol',
    reasoningEffort: 'medium',
    messages: [{ role: 'user', content: 'Explain closures.' }],
    spawnProcess: (argv, { cwd }) => {
      assert.deepEqual(argv, ['codex', 'app-server']);
      spawnedCwd = cwd;
      return createFakeRpcChild((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
        } else if (msg.method === 'thread/start') {
          threadStartParams = msg.params;
          send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_1' } } });
        } else if (msg.method === 'turn/start') {
          send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_1' } } });
          send({ jsonrpc: '2.0', id: 99, method: 'item/commandExecution/requestApproval', params: {} });
          send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { threadId: 'thr_1', delta: 'Step 1' } });
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'thr_1', delta: 'Closures capture scope.' } });
          send({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'thr_1', tokenUsage: { last: { inputTokens: 20, outputTokens: 8 } } } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed' } } });
        } else if (msg.id === 99 && msg.result) {
          approvalDecision = msg.result.decision;
        }
      });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.text, 'Closures capture scope.');
  assert.equal(result.reasoning, 'Step 1');
  assert.deepEqual(result.usage, { inputTokens: 20, outputTokens: 8 });
  assert.equal(threadStartParams.ephemeral, true);
  assert.equal(threadStartParams.sandbox, 'read-only');
  assert.equal(threadStartParams.approvalPolicy, 'never');
  assert.deepEqual(threadStartParams.config.tools, { web_search: false });
  assert.deepEqual(threadStartParams.config.mcp_servers, {});
  assert.equal(threadStartParams.config['features.memories'], false);
  assert.equal(threadStartParams.config['features.chronicle'], false);
  assert.equal(approvalDecision, 'decline');
  assert.equal(fs.existsSync(spawnedCwd), false, 'codex temp cwd must be deleted');
}

// 5. Isolated Antigravity ACP harness: plan mode, empty mcpServers, denies permissions
{
  let initParams = null;
  let newParams = null;
  let modeParams = null;
  let permissionOutcome = null;
  let spawnedCwd = null;
  const result = await runIsolatedChatTurn({
    provider: 'antigravity',
    modelId: 'google/gemini-4-neon',
    reasoningEffort: 'high',
    messages: [{ role: 'user', content: 'Hello Gemini' }],
    minAntigravityVersion: '0.0.0',
    spawnProcess: (argv, { cwd }) => {
      assert.deepEqual(argv, ['agy', 'acp', '--process-per-session']);
      spawnedCwd = cwd;
      return createFakeRpcChild((msg, send) => {
        if (msg.method === 'initialize') {
          initParams = msg.params;
          send({ jsonrpc: '2.0', id: msg.id, result: { agentInfo: { version: '2.0.0' }, agentCapabilities: {} } });
        } else if (msg.method === 'session/new') {
          newParams = msg.params;
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_agy_1' } });
        } else if (msg.method === 'session/set_mode') {
          modeParams = msg.params;
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/set_model') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          send({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: { toolCall: { kind: 'read' } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'Pondering' } } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Hi from Gemini!' } } } });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 4 } } });
        } else if (msg.id === 77 && msg.result) {
          permissionOutcome = msg.result.outcome?.outcome;
        }
      });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.text, 'Hi from Gemini!');
  assert.equal(result.reasoning, 'Pondering');
  assert.deepEqual(initParams.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false } });
  assert.deepEqual(newParams.mcpServers, []);
  assert.equal(modeParams.modeId, 'plan');
  assert.equal(permissionOutcome, 'cancelled');
  assert.equal(fs.existsSync(spawnedCwd), false);
}

// Desktop Companion preflights a signed-in client, but no captured content
// can go to any of the three runtimes before both gates have opened.
{
  const modelIds = { codex: 'codex:gpt-6-luna', claude: 'claude:claude-haiku-5-5', antigravity: 'antigravity:gemini-helium' };
  for (const [provider, modelId] of Object.entries(modelIds)) {
    const cases = ['subscription', 'other-account', 'cancelled'];
    if (provider === 'codex') cases.push('unexpected-server');
    for (const scenario of cases) {
      const allowed = scenario !== 'other-account';
      const controller = new AbortController();
      let release;
      const input = new Promise((resolve) => { release = resolve; });
      const sent = [];
      let checked = false;
      let dir;
      const turn = runIsolatedChatTurn({
        provider, modelId, companion: { readInput: () => input }, signal: controller.signal,
        messages: [{ role: 'system', content: 'Plain text only.' }],
        minAntigravityVersion: '0.0.0',
        loadClaudeSdk: async () => ({
          query: ({ prompt, options }) => {
            assert.equal(options.strictMcpConfig, true);
            assert.equal(options.permissionMode, 'dontAsk');
            assert.equal(options.persistSession, false);
            assert.equal(options.model, 'claude-haiku-5-5');
            assert.deepEqual(options.tools, []);
            dir = options.cwd;
            return {
              close() {},
              async accountInfo() {
                checked = true;
                return { subscriptionType: 'max', apiProvider: 'firstParty', apiKeySource: allowed ? 'none' : 'user' };
              },
              async *[Symbol.asyncIterator]() {
                for await (const item of prompt) sent.push(item.message.content);
                yield { type: 'result', subtype: 'success', result: 'answer' };
              },
            };
          },
        }),
        resolveClaudeBinary: async () => '/fake/claude',
        spawnProcess: (argv, { cwd }) => {
          dir = cwd;
          if (provider === 'antigravity') assert.ok(argv.includes('--sandbox'));
          return createFakeRpcChild((msg, send) => {
            const respond = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
            if (msg.method === 'initialize') {
              respond({ agentInfo: { version: '2.0.0' }, agentCapabilities: { promptCapabilities: { image: true } } });
            } else if (msg.method === 'account/read') {
              checked = true;
              respond({ account: { type: allowed ? 'chatgpt' : 'apiKey' } });
            } else if (msg.method === 'config/read') {
              respond({ config: { mcp_servers: { example: { command: 'example', args: ['private'] } } } });
            } else if (msg.method === 'thread/start') {
              assert.equal(msg.params.model, 'gpt-6-luna');
              assert.equal(msg.params.modelProvider, 'openai');
              assert.equal(msg.params.ephemeral, true);
              assert.equal(msg.params.config['features.shell_tool'], false);
              assert.equal(msg.params.config['features.apps'], false);
              assert.equal(msg.params.config['features.plugins'], false);
              assert.deepEqual(msg.params.config.mcp_servers, { example: { enabled: false } });
              assert.equal(msg.params.config['features.hooks'], false);
              assert.equal(msg.params.config.web_search, 'disabled');
              assert.equal(msg.params.config['features.memories'], false);
              respond({ thread: { id: 't' } });
              if (scenario === 'unexpected-server') {
                send({ method: 'mcpServer/startupStatus/updated', params: { threadId: 't', status: 'starting' } });
              }
            } else if (msg.method === 'turn/start') {
              sent.push(msg.params.input);
              respond({ turn: { id: 'r' } });
              send({ method: 'item/agentMessage/delta', params: { threadId: 't', delta: 'answer' } });
              send({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'r', status: 'completed' } } });
            } else if (msg.method === 'session/new') {
              checked = true;
              respond({ sessionId: 'test-companion', _meta: { antigravity: { tier: allowed ? { name: 'Pro' } : null } } });
            } else if (msg.method === 'session/set_model') {
              assert.equal(msg.params.modelId, 'gemini-helium');
              respond({});
            } else if (msg.method === 'session/set_mode') {
              assert.equal(msg.params.modeId, 'plan');
              respond({});
            } else if (msg.method === 'session/prompt') {
              sent.push(msg.params.prompt);
              send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'answer' } } } });
              respond({ stopReason: 'end_turn' });
            } else if (msg.method === 'session/close') respond({});
          });
        },
      });
      await waitFor(() => checked);
      assert.equal(sent.length, 0);
      if (scenario === 'cancelled') controller.abort();
      release({ prompt: 'test observation', jpeg: 'test-image' });
      const result = await turn;
      if (scenario === 'subscription') {
        assert.equal(result.text, 'answer', provider);
        assert.equal(sent.length, 1);
        assert.match(sent[0][0].text, /test observation/);
        assert.equal(sent[0][1].type, 'image');
        assert.match(JSON.stringify(sent[0][1]), /test-image/);
      } else {
        assert.equal(result.ok, false);
        assert.equal(sent.length, 0);
        if (!allowed) assert.equal(result.isAuthOrUnavailable, true);
        if (scenario === 'cancelled') {
          assert.equal(result.errorCode, 'machine_stopped', `${provider} abort must not look like an auth error`);
          assert.ok(!result.isAuthOrUnavailable);
        }
      }
      assert.equal(fs.existsSync(dir), false, 'remove isolated work directory');
    }
  }
  // Idle standby death on Codex/Antigravity exits immediately without waiting for input.
  for (const [provider, modelId] of [['codex', 'codex:gpt-6-luna'], ['antigravity', 'antigravity:gemini-helium']]) {
    let dir;
    let fakeChild;
    let ready = false;
    const neverInput = new Promise(() => {});
    const turn = runIsolatedChatTurn({
      provider, modelId, companion: { readInput: () => neverInput },
      messages: [{ role: 'system', content: 'Plain text only.' }],
      minAntigravityVersion: '0.0.0',
      spawnProcess: (_argv, { cwd }) => {
        dir = cwd;
        fakeChild = createFakeRpcChild((msg, send) => {
          const respond = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
          if (msg.method === 'initialize') respond({ agentInfo: { version: '2.0.0' }, agentCapabilities: {} });
          else if (msg.method === 'account/read') respond({ account: { type: 'chatgpt' } });
          else if (msg.method === 'config/read') respond({ config: { mcp_servers: {} } });
          else if (msg.method === 'thread/start') { respond({ thread: { id: 't' } }); ready = true; }
          else if (msg.method === 'session/new') respond({ sessionId: 's', _meta: { antigravity: { tier: { name: 'Pro' } } } });
          else if (msg.method === 'session/set_mode') respond({});
          else if (msg.method === 'session/set_model') { respond({}); ready = true; }
        });
        return fakeChild;
      },
    });
    await waitFor(() => ready);
    fakeChild.emit('close', 1, null);
    const result = await turn;
    assert.equal(result.ok, false);
    assert.equal(fs.existsSync(dir), false, `${provider} standby exit cleans up tmpDir`);
  }
  // Claude Companion enforces handshake timeout on accountInfo().
  {
    const keepAlive = setInterval(() => {}, 10);
    try {
      const result = await runIsolatedChatTurn({
        provider: 'claude', modelId: 'claude:claude-haiku-5-5',
        companion: { readInput: () => new Promise(() => {}) },
        messages: [{ role: 'system', content: 'Plain text only.' }],
        handshakeTimeoutMs: 40,
        loadClaudeSdk: async () => ({
          query: () => ({
            close() {},
            accountInfo: () => new Promise(() => {}),
            async *[Symbol.asyncIterator]() {},
          }),
        }),
        resolveClaudeBinary: async () => '/fake/claude',
      });
      assert.equal(result.ok, false);
      assert.equal(result.errorCode, 'machine_timeout');
    } finally {
      clearInterval(keepAlive);
    }
  }
}

// 6. Isolated Grok & Muse harnesses
{
  let grokArgv = null;
  let grokMode = null;
  const grokRes = await runIsolatedChatTurn({
    provider: 'grok',
    modelId: 'x-ai/grok-4.6',
    messages: [{ role: 'user', content: 'Ping' }],
    spawnProcess: (argv) => {
      grokArgv = argv;
      return createFakeRpcChild((msg, send) => {
        if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_grok' } });
        else if (msg.method === 'session/set_mode') {
          grokMode = msg.params.modeId;
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Pong' } } } });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });
    },
  });
  assert.deepEqual(grokArgv, ['grok', 'agent', '-m', 'grok-4.6', 'stdio']);
  assert.equal(grokMode, 'default');
  assert.equal(grokRes.ok, true);
  assert.equal(grokRes.text, 'Pong');

  let museArgv = null;
  let museEnv = null;
  let museSettingsJson = null;
  const museRes = await runIsolatedChatTurn({
    provider: 'muse',
    modelId: 'meta/muse-wonder',
    messages: [{ role: 'user', content: 'Hello Muse' }],
    spawnProcess: (argv, { env }) => {
      museArgv = argv;
      museEnv = env;
      museSettingsJson = JSON.parse(fs.readFileSync(`${env.XDG_CONFIG_HOME}/muse/settings.json`, 'utf8'));
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({ payload_type: 'run.output.delta', payload: { text: 'Muse reply' } })}\n`);
        child.stdout.write(`${JSON.stringify({ payload_type: 'run.terminal.completed', payload: { terminal: 'completed' } })}\n`);
        child.emit('close', 0);
      });
      return child;
    },
  });
  assert.ok(museArgv.includes('--disable-approval'));
  assert.ok(museArgv.includes('--disable-write'));
  assert.ok(museArgv.includes('--disable-shell'));
  assert.ok(museArgv.includes('muse-wonder-1.0'));
  assert.deepEqual(museSettingsJson.mcp_servers, {});
  assert.equal(fs.existsSync(museEnv.XDG_CONFIG_HOME), false, 'muse isolated XDG root must be cleaned up');
  assert.equal(museRes.ok, true);
  assert.equal(museRes.text, 'Muse reply');
}

// 7. Worker lifecycle: opt-in default, heartbeat, claim, monotonic progress, cancellation, offline beacon
{
  const heartbeats = [];
  const progressCalls = [];
  const finishCalls = [];
  const offlineCalls = [];
  const queuedJobs = [
    {
      jobId: 'job_1',
      leaseId: 'lease_1',
      provider: 'claude',
      modelId: 'claude-opus-5-5',
      promptPayload: JSON.stringify({
        version: 1,
        isolatedTextOnly: true,
        messages: [{ role: 'user', content: 'Hello!' }],
      }),
      attempt: 1,
    },
  ];
  let cancelledViaHeartbeat = [];

  const mockClient = {
    currentAccount: async () => 'user:u1',
    sendChatInferenceHeartbeat: async (payload) => {
      heartbeats.push(payload);
      return { ok: true, now: Date.now(), cancelledJobIds: cancelledViaHeartbeat };
    },
    reportChatInferenceOffline: async (payload) => {
      offlineCalls.push(payload);
      return { ok: true };
    },
    claimChatInferenceJob: async ({ signal }) => {
      if (queuedJobs.length > 0) return { job: queuedJobs.shift() };
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 200);
        timer.unref?.();
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      return { job: null };
    },
    reportChatInferenceProgress: async (payload) => {
      progressCalls.push(payload);
      return { ok: true, cancelled: payload.jobId === 'job_cancel_progress' };
    },
    finishChatInferenceJob: async (payload) => {
      finishCalls.push(payload);
      return { ok: true };
    },
  };

  let activeAbortObserved = false;
  const worker = createChatInferenceWorker({
    client: mockClient,
    getMachineId: async () => 'mach_test_1',
    getMachineName: async () => 'Test Mac',
    platform: 'darwin',
    isSignedIn: async () => true,
    listModels: async () => [
      { id: 'claude:claude-opus-5-5', slug: 'claude-opus-5-5', label: 'Claude Opus 5.5', providerId: 'claude', available: true },
    ],
    heartbeatMs: 120,
    claimWaitMs: 150,
    progressThrottleMs: 15,
    runTurn: async ({ messages, signal, onProgress }) => {
      const content = messages[0]?.content ?? '';
      if (content === 'cancel-me') {
        onProgress({ text: 'Starting...' });
        await new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            activeAbortObserved = true;
            resolve();
          }, { once: true });
        });
        return { ok: false, cancelled: true, errorCode: 'machine_stopped', errorMessage: 'Cancelled' };
      }
      if (content === 'quota-hit') {
        return { ok: false, errorCode: 'machine_quota_exhausted', errorMessage: '429 rate limit', isQuota: true };
      }
      onProgress({ text: 'Part 1', reasoning: 'Thought 1' });
      await new Promise((r) => setTimeout(r, 30));
      onProgress({ text: 'Part 1 + Part 2', reasoning: 'Thought 1' });
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true, text: 'Part 1 + Part 2', reasoning: 'Thought 1', usage: { inputTokens: 10, outputTokens: 20 } };
    },
    log: () => {},
  });

  // Off by default even when signed in.
  assert.equal(worker.getState().enabled, false);
  assert.equal(worker.getState().status, 'off');
  worker.accountChanged(true);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(heartbeats.length, 0, 'must not heartbeat when disabled');

  // Opt in -> heartbeat + claim + monotonic progress + finish.
  worker.configure({ enabled: true, allowedProviders: { codex: true, claude: true, antigravity: true, grok: true, muse: true } });
  await waitFor(() => finishCalls.some((c) => c.jobId === 'job_1'));

  assert.ok(heartbeats.length >= 1);
  assert.equal(heartbeats[0].machineId, 'mach_test_1');
  assert.equal(heartbeats[0].protocolVersion, 2);
  assert.deepEqual(heartbeats[0].capabilities, ['full-agent', 'chat-tools', 'warm-sessions', 'multimodal']);

  const job1Progress = progressCalls.filter((p) => p.jobId === 'job_1');
  assert.ok(job1Progress.length >= 1);
  for (let i = 1; i < job1Progress.length; i += 1) {
    assert.ok(job1Progress[i].seq > job1Progress[i - 1].seq, 'progress seq must be strictly monotonic');
  }
  const job1Finish = finishCalls.find((f) => f.jobId === 'job_1');
  assert.equal(job1Finish.ok, true);
  assert.equal(job1Finish.text, 'Part 1 + Part 2');
  assert.deepEqual(job1Finish.usage, { inputTokens: 10, outputTokens: 20 });

  // Cancellation via progress response.
  queuedJobs.push({
    jobId: 'job_cancel_progress',
    leaseId: 'lease_2',
    provider: 'claude',
    modelId: 'claude-opus-5-5',
    promptPayload: JSON.stringify({ version: 1, isolatedTextOnly: true, messages: [{ role: 'user', content: 'cancel-me' }] }),
    attempt: 1,
  });
  await waitFor(() => finishCalls.some((c) => c.jobId === 'job_cancel_progress'));
  assert.equal(activeAbortObserved, true);
  assert.equal(finishCalls.find((f) => f.jobId === 'job_cancel_progress').cancelled, true);

  // Cancellation via heartbeat cancelledJobIds.
  activeAbortObserved = false;
  queuedJobs.push({
    jobId: 'job_cancel_hb',
    leaseId: 'lease_3',
    provider: 'claude',
    modelId: 'claude-opus-5-5',
    promptPayload: JSON.stringify({ version: 1, isolatedTextOnly: true, messages: [{ role: 'user', content: 'cancel-me' }] }),
    attempt: 1,
  });
  await waitFor(() => worker.getState().activeJobs.some((j) => j.jobId === 'job_cancel_hb'));
  cancelledViaHeartbeat = ['job_cancel_hb'];
  await waitFor(() => finishCalls.some((c) => c.jobId === 'job_cancel_hb'));
  cancelledViaHeartbeat = [];
  assert.equal(activeAbortObserved, true);
  assert.equal(finishCalls.find((f) => f.jobId === 'job_cancel_hb').cancelled, true);

  // Quota exhaustion sets provider cooldown.
  queuedJobs.push({
    jobId: 'job_quota',
    leaseId: 'lease_4',
    provider: 'claude',
    modelId: 'claude-opus-5-5',
    promptPayload: JSON.stringify({ version: 1, isolatedTextOnly: true, messages: [{ role: 'user', content: 'quota-hit' }] }),
    attempt: 1,
  });
  await waitFor(() => finishCalls.some((c) => c.jobId === 'job_quota'));
  assert.equal(finishCalls.find((f) => f.jobId === 'job_quota').errorCode, 'machine_quota_exhausted');
  await waitFor(() => worker.getState().providers.find((p) => p.id === 'claude')?.quotaHealth === 'exhausted');

  // Disabling sends proactive offline beacon.
  worker.configure({ enabled: false });
  await waitFor(() => offlineCalls.length >= 1);
  assert.equal(offlineCalls[0].machineId, 'mach_test_1');
  assert.equal(worker.getState().status, 'off');
  worker.stop();
}

// 8. durango-client.js chat-inference HTTP contract
{
  const requests = [];
  const client = createDurangoClient({
    credentials: {
      get: async () => ({ key: 'dgo_test_key', keyId: 'k1', baseUrl: 'https://durango.sh' }),
      refresh: async () => ({ key: 'dgo_test_key', keyId: 'k1', baseUrl: 'https://durango.sh' }),
      peek: async () => ({ key: 'dgo_test_key', keyId: 'k1', baseUrl: 'https://durango.sh' }),
    },
    readSession: async () => ({ token: 'sess_1', user: { id: 'u_1' } }),
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), method: init.method, headers: init.headers, body: JSON.parse(init.body) });
      const pathname = new URL(url).pathname;
      if (pathname.endsWith('/heartbeat')) {
        return new Response(JSON.stringify({ ok: true, now: 12345, cancelledJobIds: ['j_cancel'] }), { status: 200 });
      }
      if (pathname.endsWith('/claim')) {
        return new Response(
          JSON.stringify({
            job: {
              jobId: 'j_1',
              leaseId: 'l_1',
              provider: 'codex',
              modelId: 'gpt-6.1-sol',
              promptPayload: '{"version":1,"isolatedTextOnly":true,"messages":[]}',
              attempt: 1,
            },
          }),
          { status: 200 }
        );
      }
      if (pathname.endsWith('/progress')) {
        return new Response(JSON.stringify({ ok: true, cancelled: false }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  const hb = await client.sendChatInferenceHeartbeat({ machineId: 'm_1', name: 'My Mac', platform: 'darwin', providers: [] });
  assert.deepEqual(hb, { ok: true, now: 12345, cancelledJobIds: ['j_cancel'] });

  const claimed = await client.claimChatInferenceJob({ machineId: 'm_1', waitMs: 5000 });
  assert.equal(claimed.job?.jobId, 'j_1');
  assert.equal(claimed.job?.provider, 'codex');

  const prog = await client.reportChatInferenceProgress({ jobId: 'j_1', machineId: 'm_1', leaseId: 'l_1', seq: 1, text: 'hi' });
  assert.deepEqual(prog, { ok: true, cancelled: false });

  const fin = await client.finishChatInferenceJob({ jobId: 'j_1', machineId: 'm_1', leaseId: 'l_1', ok: true, text: 'hi' });
  assert.deepEqual(fin, { ok: true });

  const off = await client.reportChatInferenceOffline({ machineId: 'm_1' });
  assert.deepEqual(off, { ok: true });

  assert.equal(requests.length, 5);
  for (const req of requests) {
    assert.equal(req.headers['x-durango-machine-id'], 'm_1');
  }
  assert.equal(new URL(requests[0].url).pathname, '/api/v1/code/chat-inference/heartbeat');
  assert.equal(new URL(requests[1].url).pathname, '/api/v1/code/chat-inference/claim');
  assert.equal(new URL(requests[2].url).pathname, '/api/v1/code/chat-inference/jobs/j_1/progress');
  assert.equal(new URL(requests[3].url).pathname, '/api/v1/code/chat-inference/jobs/j_1/finish');
  assert.equal(new URL(requests[4].url).pathname, '/api/v1/code/chat-inference/offline');
}

// 9. durango-client.js auto-refreshes unbound legacy keys on 403 device_key_required
{
  let refreshes = 0;
  let calls = 0;
  const authHeaders = [];
  const client = createDurangoClient({
    credentials: {
      get: async () => ({ key: 'dgo_unbound_legacy', keyId: 'k_old', baseUrl: 'https://durango.sh' }),
      refresh: async (oldKeyId) => {
        assert.equal(oldKeyId, 'k_old');
        refreshes += 1;
        return { key: 'dgo_bound_new', keyId: 'k_new', baseUrl: 'https://durango.sh' };
      },
      peek: async () => ({ key: 'dgo_unbound_legacy', keyId: 'k_old', baseUrl: 'https://durango.sh' }),
    },
    readSession: async () => ({ token: 'sess_1', user: { id: 'u_1' } }),
    fetchImpl: async (_url, init) => {
      calls += 1;
      authHeaders.push(init.headers.authorization);
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: 'A device-bound Durango Code key is required for Chat inference.',
              code: 'device_key_required',
            },
          }),
          { status: 403 }
        );
      }
      return new Response(JSON.stringify({ ok: true, now: 67890, cancelledJobIds: [] }), { status: 200 });
    },
  });

  const hb = await client.sendChatInferenceHeartbeat({ machineId: 'm_1', name: 'My Mac', platform: 'darwin', providers: [] });
  assert.deepEqual(hb, { ok: true, now: 67890, cancelledJobIds: [] });
  assert.equal(refreshes, 1);
  assert.deepEqual(authHeaders, ['Bearer dgo_unbound_legacy', 'Bearer dgo_bound_new']);

  // Persistent 403 device_key_required after one refresh stops retrying and throws.
  let persistentRefreshes = 0;
  let persistentCalls = 0;
  const failingClient = createDurangoClient({
    credentials: {
      get: async () => ({ key: 'dgo_old', keyId: 'k1', baseUrl: 'https://durango.sh' }),
      refresh: async () => {
        persistentRefreshes += 1;
        return { key: 'dgo_still_bad', keyId: 'k2', baseUrl: 'https://durango.sh' };
      },
      peek: async () => ({ key: 'dgo_old', keyId: 'k1', baseUrl: 'https://durango.sh' }),
    },
    readSession: async () => ({ token: 'sess_1', user: { id: 'u_1' } }),
    fetchImpl: async () => {
      persistentCalls += 1;
      return new Response(
        JSON.stringify({ error: { message: 'Still unbound', code: 'device_key_required' } }),
        { status: 403 }
      );
    },
  });
  await assert.rejects(
    () => failingClient.sendChatInferenceHeartbeat({ machineId: 'm_1', name: 'My Mac', platform: 'darwin', providers: [] }),
    (err) => err?.status === 403 && err?.apiCode === 'device_key_required'
  );
  assert.equal(persistentRefreshes, 1);
  assert.equal(persistentCalls, 2);
}

// 10. Full-capability Codex turn: real workspace, full access, orion + durango_chat MCP,
//     narration paragraph break after tool calls, activity tracking, and warm session resume.
{
  const sessions = createChatInferenceSessionStore();
  const threadStarts = [];
  const threadResumes = [];
  const turnInputs = [];
  const approvals = [];
  const progressEvents = [];
  let releasedOrion = false;
  let releasedChat = false;

  const spawnCodex = (_argv, opts) => {
    assert.equal(opts.cwd, '/tmp');
    return createFakeRpcChild((msg, send) => {
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: {} });
        return;
      }
      if (msg.method === 'thread/start') {
        threadStarts.push(msg.params);
        send({ id: msg.id, result: { thread: { id: 'codex_thread_full_1' } } });
        return;
      }
      if (msg.method === 'thread/resume') {
        threadResumes.push(msg.params);
        send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
        return;
      }
      if (msg.method === 'turn/start') {
        turnInputs.push(msg.params.input[0].text);
        send({ id: msg.id, result: { turn: { id: 'turn_full_1' } } });
        send({ method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: 'turn_full_1' } } });
        // First turn simulates pre-tool narration + MCP tool call + post-tool answer.
        if (turnInputs.length === 1) {
          send({ method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, delta: "I'll check your notes." } });
          send({
            method: 'item/started',
            params: { threadId: msg.params.threadId, item: { id: 'tc_1', type: 'mcpToolCall', tool: 'mcp__durango_chat__read_note' } },
          });
          send({ id: 999, method: 'command/requestApproval', params: {} });
          send({
            method: 'item/completed',
            params: { threadId: msg.params.threadId, item: { id: 'tc_1', type: 'mcpToolCall', status: 'completed' } },
          });
          send({ method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, delta: 'Happy Saturday!' } });
        } else {
          send({ method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, delta: 'Follow-up done.' } });
        }
        send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: 'turn_full_1', status: 'completed' } } });
        return;
      }
      if (msg.id === 999) {
        approvals.push(msg.result);
      }
    });
  };

  const turn1 = await runChatInferenceTurn({
    provider: 'codex',
    modelId: 'openai/gpt-6.1-sol',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'chat_thread_1',
    workDir: '/tmp',
    sessions,
    tools: [{ name: 'read_note', description: 'Read note', inputSchema: { type: 'object', properties: {} } }],
    callServerTool: async () => ({ ok: true, text: '{}' }),
    registerOrionMcp: async () => ({
      name: 'orion',
      command: 'node',
      args: ['orion-shim.js'],
      release: () => { releasedOrion = true; },
    }),
    registerChatTools: async () => ({
      name: 'durango_chat',
      command: 'node',
      args: ['chat-shim.js'],
      release: () => { releasedChat = true; },
    }),
    messages: [
      { role: 'system', content: 'Talk like a warm, attentive friend.' },
      { role: 'user', content: "What's on for today?" },
    ],
    spawnProcess: spawnCodex,
    onProgress: (snap) => progressEvents.push(snap),
  });

  assert.equal(turn1.ok, true);
  assert.equal(turn1.text, "I'll check your notes.\n\nHappy Saturday!");
  assert.equal(threadStarts.length, 1);
  assert.equal(threadStarts[0].sandbox, 'danger-full-access');
  assert.equal(threadStarts[0].ephemeral, false);
  assert.equal(threadStarts[0].config.tools.web_search, true);
  assert.equal(threadStarts[0].config['mcp_servers.orion.command'], 'node');
  assert.equal(threadStarts[0].config['mcp_servers.durango_chat.command'], 'node');
  assert.equal(releasedOrion, true);
  assert.equal(releasedChat, true);
  assert.deepEqual(turn1.activity, [{ id: 'tc_1', name: 'read_note', status: 'done' }]);
  assert.ok(progressEvents.some((p) => Array.isArray(p.activity) && p.activity[0]?.name === 'read_note'));

  // Follow-up turn on same threadId resumes the Codex session and sends only the new message.
  const turn2 = await runChatInferenceTurn({
    provider: 'codex',
    modelId: 'openai/gpt-6.1-sol',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'chat_thread_1',
    workDir: '/tmp',
    sessions,
    messages: [
      { role: 'system', content: 'Talk like a warm, attentive friend.' },
      { role: 'user', content: "What's on for today?" },
      { role: 'assistant', content: "I'll check your notes.\n\nHappy Saturday!" },
      { role: 'user', content: 'And tomorrow?' },
    ],
    spawnProcess: spawnCodex,
  });

  assert.equal(turn2.ok, true);
  assert.equal(turn2.text, 'Follow-up done.');
  assert.equal(threadResumes.length, 1);
  assert.equal(threadResumes[0].threadId, 'codex_thread_full_1');
  assert.equal(turnInputs[1], 'And tomorrow?');
}

// 11. durango-client.js callChatInferenceTool contract
{
  let captured = null;
  const client = createDurangoClient({
    credentials: {
      get: async () => ({ key: 'dgo_key', keyId: 'k1', baseUrl: 'https://durango.sh' }),
      refresh: async () => ({ key: 'dgo_key', keyId: 'k1', baseUrl: 'https://durango.sh' }),
      peek: async () => ({ key: 'dgo_key', keyId: 'k1', baseUrl: 'https://durango.sh' }),
    },
    readSession: async () => ({ token: 'sess_1', user: { id: 'u_1' } }),
    fetchImpl: async (url, init) => {
      captured = { url: String(url), body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ ok: true, result: { title: 'Daily Note', body: 'Phase 2' } }), { status: 200 });
    },
  });
  const res = await client.callChatInferenceTool({
    jobId: 'cjob_tool_1',
    machineId: 'mach_1',
    leaseId: 'lease_1',
    toolCallId: 'ct_1',
    accessMode: 'workspace-write',
    name: 'read_note',
    input: { date: '2026-12-19' },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.result, { title: 'Daily Note', body: 'Phase 2' });
  assert.equal(captured.url, 'https://durango.sh/api/v1/code/chat-inference/jobs/cjob_tool_1/tool');
  assert.equal(captured.body.name, 'read_note');
  assert.equal(captured.body.accessMode, 'workspace-write');
  assert.deepEqual(captured.body.input, { date: '2026-12-19' });
}

// 12. Antigravity warm session resume suppresses replayed history chunks during session/load
{
  const sessions = createChatInferenceSessionStore();
  let loads = 0;
  const spawnAgy = () =>
    createFakeRpcChild((msg, send) => {
      if (msg.method === 'initialize') {
        send({
          id: msg.id,
          result: {
            agentInfo: { version: '99.0.0' },
            agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } },
          },
        });
        return;
      }
      if (msg.method === 'session/new') {
        send({ id: msg.id, result: { sessionId: 'agy_sess_1' } });
        return;
      }
      if (msg.method === 'session/load') {
        loads += 1;
        // Simulate agy acp replaying prior assistant chunks before resolving session/load.
        send({
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'OLD REPLAYED REPLY ' } } },
        });
        send({
          method: 'session/update',
          params: { update: { sessionUpdate: 'tool_call', toolCallId: 'old_tc', title: 'old_tool' } },
        });
        send({ id: msg.id, result: {} });
        return;
      }
      if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/close') {
        send({ id: msg.id, result: {} });
        return;
      }
      if (msg.method === 'session/prompt') {
        const text = loads > 0 ? 'Fresh follow-up!' : 'First reply!';
        send({
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { text } } },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    });

  const t1 = await runChatInferenceTurn({
    provider: 'antigravity',
    modelId: 'gemini-4-neon',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'agy_thread_1',
    workDir: '/tmp',
    sessions,
    messages: [{ role: 'user', content: 'Hello' }],
    spawnProcess: spawnAgy,
  });
  assert.equal(t1.ok, true);
  assert.equal(t1.text, 'First reply!');

  const t2 = await runChatInferenceTurn({
    provider: 'antigravity',
    modelId: 'gemini-4-neon',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'agy_thread_1',
    workDir: '/tmp',
    sessions,
    messages: [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'First reply!' },
      { role: 'user', content: 'Next question' },
    ],
    spawnProcess: spawnAgy,
  });
  assert.equal(loads, 1);
  assert.equal(t2.ok, true);
  assert.equal(t2.text, 'Fresh follow-up!');
  assert.equal(t2.activity, undefined);
}

// 13. Claude Code headless turns configure canUseTool / allowedTools per accessMode
{
  let capturedOptions = null;
  const fakeSdk = {
    query: ({ options }) => {
      capturedOptions = options;
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'result', subtype: 'success', is_error: false, result: 'OK', session_id: 'cl_sess_1' };
        },
        close() {},
      };
    },
  };
  const res = await runChatInferenceTurn({
    provider: 'claude',
    modelId: 'claude-opus-5-5',
    accessMode: 'read-only',
    isolatedTextOnly: false,
    threadId: 'cl_thread_1',
    workDir: '/tmp',
    tools: [{ name: 'read_note', description: 'Read note', inputSchema: { type: 'object', properties: {} } }],
    callServerTool: async () => ({ ok: true, text: '{}' }),
    registerChatTools: async () => ({ name: 'durango_chat', command: 'node', args: ['shim.js'], release: () => {} }),
    messages: [{ role: 'user', content: 'Hi' }],
    loadClaudeSdk: async () => fakeSdk,
  });
  assert.equal(res.ok, true);
  assert.ok(Array.isArray(capturedOptions.allowedTools));
  assert.ok(capturedOptions.allowedTools.includes('mcp__durango_chat__*'));
  assert.equal(typeof capturedOptions.canUseTool, 'function');
  const chatAllow = await capturedOptions.canUseTool('mcp__durango_chat__read_note', { id: '1' }, {});
  assert.equal(chatAllow.behavior, 'allow');
  const orionDeny = await capturedOptions.canUseTool('mcp__orion__browser_open', {}, {});
  assert.equal(orionDeny.behavior, 'deny');
  const bashDeny = await capturedOptions.canUseTool('Bash', { command: 'rm -rf /' }, {});
  assert.equal(bashDeny.behavior, 'deny');
}

// 14. Multimodal image & PDF attachments pass natively and materialize to disk across harnesses
{
  const pngDataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  const pdfDataUrl = 'data:application/pdf;base64,JVBERi0xLjQK';
  const multiMessages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Summarize this screenshot and PDF' },
        { type: 'image_url', image_url: { url: pngDataUrl } },
        { type: 'file', file: { filename: 'report.pdf', file_data: pdfDataUrl } },
      ],
    },
  ];

  // Claude receives native image + document blocks AND saved file paths.
  let claudeYielded = null;
  let savedPathExistedDuringTurn = false;
  const fakeClaudeSdk = {
    query: ({ prompt }) => ({
      async *[Symbol.asyncIterator]() {
        if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
          for await (const item of prompt) claudeYielded = item;
        }
        const textBlock = claudeYielded?.message?.content?.find((b) => b.type === 'text')?.text ?? '';
        const match = /saved at ([^)]+report\.pdf)/.exec(textBlock);
        if (match) {
          const fs = await import('node:fs');
          savedPathExistedDuringTurn = fs.existsSync(match[1]);
        }
        yield { type: 'result', subtype: 'success', is_error: false, result: 'Read both', session_id: 'cl_mm_1' };
      },
      close() {},
    }),
  };
  const claudeRes = await runChatInferenceTurn({
    provider: 'claude',
    modelId: 'claude-opus-5-5',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'cl_mm_thread',
    workDir: '/tmp',
    messages: multiMessages,
    loadClaudeSdk: async () => fakeClaudeSdk,
  });
  assert.equal(claudeRes.ok, true);
  assert.equal(savedPathExistedDuringTurn, true);
  const claudeContent = claudeYielded?.message?.content ?? [];
  assert.ok(claudeContent.some((b) => b.type === 'image' && b.source?.media_type === 'image/png' && b.source?.data === 'iVBORw0KGgo='));
  assert.ok(claudeContent.some((b) => b.type === 'document' && b.source?.media_type === 'application/pdf' && b.source?.data === 'JVBERi0xLjQK'));

  // Codex receives native image input + materialized PDF path and still resumes warm sessions.
  const codexSessions = createChatInferenceSessionStore();
  const codexInputs = [];
  let codexResumes = 0;
  const spawnCodexMm = () =>
    createFakeRpcChild((msg, send) => {
      if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
      if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'cx_mm_1' } } });
      if (msg.method === 'thread/resume') {
        codexResumes += 1;
        return send({ id: msg.id, result: { thread: { id: 'cx_mm_1' } } });
      }
      if (msg.method === 'turn/start') {
        codexInputs.push(msg.params.input);
        send({ id: msg.id, result: { turn: { id: 'turn_1' } } });
        send({ method: 'item/agentMessage/delta', params: { threadId: 'cx_mm_1', delta: 'Codex saw it' } });
        send({ method: 'turn/completed', params: { threadId: 'cx_mm_1', turn: { id: 'turn_1', status: 'completed' } } });
      }
    });
  const cx1 = await runChatInferenceTurn({
    provider: 'codex',
    modelId: 'gpt-6.3-astra',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'cx_mm_thread',
    workDir: '/tmp',
    sessions: codexSessions,
    messages: multiMessages,
    spawnProcess: spawnCodexMm,
  });
  assert.equal(cx1.ok, true);
  assert.ok(codexInputs[0].some((p) => p.type === 'image' && p.url === pngDataUrl));
  assert.ok(codexInputs[0][0].text.includes('report.pdf'));
  const cx2 = await runChatInferenceTurn({
    provider: 'codex',
    modelId: 'gpt-6.3-astra',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'cx_mm_thread',
    workDir: '/tmp',
    sessions: codexSessions,
    messages: [
      ...multiMessages,
      { role: 'assistant', content: 'Codex saw it' },
      { role: 'user', content: 'Follow up question' },
    ],
    spawnProcess: spawnCodexMm,
  });
  assert.equal(cx2.ok, true);
  assert.equal(codexResumes, 1);
  assert.equal(codexInputs[1].some((p) => p.type === 'image'), false);

  // Antigravity ACP receives native image blocks when capability is advertised.
  let agyPromptBlocks = null;
  const spawnAgyMm = () =>
    createFakeRpcChild((msg, send) => {
      if (msg.method === 'initialize') {
        return send({
          id: msg.id,
          result: {
            agentInfo: { version: '99.0.0' },
            agentCapabilities: { promptCapabilities: { image: true } },
          },
        });
      }
      if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 'agy_mm_1' } });
      if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/close') {
        return send({ id: msg.id, result: {} });
      }
      if (msg.method === 'session/prompt') {
        agyPromptBlocks = msg.params.prompt;
        send({
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Agy saw it' } } },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    });
  const agyRes = await runChatInferenceTurn({
    provider: 'antigravity',
    modelId: 'gemini-4-neon',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'agy_mm_thread',
    workDir: '/tmp',
    messages: multiMessages,
    spawnProcess: spawnAgyMm,
  });
  assert.equal(agyRes.ok, true);
  assert.ok(agyPromptBlocks.some((b) => b.type === 'image' && b.mimeType === 'image/png' && b.data === 'iVBORw0KGgo='));
  assert.ok(agyPromptBlocks[0].text.includes('report.pdf'));
}

// 15. Multimodal capability, path traversal sanitization, scratch cleanup, defensive caps, and memoryDisabled forwarding
{
  const { CHAT_INFERENCE_CAPABILITIES } = await import('../src/main/chat-inference-worker.js');
  assert.ok(CHAT_INFERENCE_CAPABILITIES.includes('multimodal'));

  let savedPath = null;
  let receivedMemoryDisabled = null;
  let blockCount = 0;
  const manyParts = [
    { type: 'text', text: 'check traversal and cap' },
    { type: 'file', file: { filename: '../../../etc/passwd.pdf', file_data: 'data:application/pdf;base64,JVBERi0xLjQK' } },
    ...Array.from({ length: 24 }, () => ({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' },
    })),
  ];
  const fakeSdk = {
    query: ({ prompt }) => ({
      async *[Symbol.asyncIterator]() {
        if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
          for await (const item of prompt) {
            const blocks = item?.message?.content ?? [];
            blockCount = blocks.filter((b) => b.type === 'image' || b.type === 'document').length;
            const textBlock = blocks.find((b) => b.type === 'text')?.text ?? '';
            const match = /saved at ([^)]+passwd\.pdf)/.exec(textBlock);
            if (match) savedPath = match[1];
          }
        }
        yield { type: 'result', subtype: 'success', is_error: false, result: 'Safe', session_id: 'cl_safe_1' };
      },
      close() {},
    }),
  };
  const res = await runChatInferenceTurn({
    provider: 'claude',
    modelId: 'claude-opus-5-5',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    memoryDisabled: true,
    threadId: 'cl_safe_thread',
    workDir: '/tmp',
    registerOrionMcp: async ({ memoryDisabled }) => {
      receivedMemoryDisabled = memoryDisabled;
      return { name: 'orion', command: 'node', args: ['shim.js'], release: () => {} };
    },
    messages: [{ role: 'user', content: manyParts }],
    loadClaudeSdk: async () => fakeSdk,
  });
  assert.equal(res.ok, true);
  assert.equal(receivedMemoryDisabled, true);
  assert.equal(blockCount, 20);
  assert.ok(savedPath && !savedPath.includes('..') && savedPath.includes('durango-chat-'));
  const fs = await import('node:fs');
  assert.equal(fs.existsSync(savedPath), false);
}

// 16. Compact durango_chat bridge schemas and Orion duplicate-tool trimming
{
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { createOrionMcpBridgeHandler } = require('../src/mcp-bridge-shim.cjs');
  const { overlappingOrionToolsForChat } = await import('../src/main/chat-inference-harnesses.js');

  const sampleChatTools = [
    {
      name: 'get_current_time',
      description: 'Get the current time in the user timezone.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'show_chart',
      description: 'Render an interactive chart card inline in Durango Chat. Supports bar, line, area, pie, and radar charts with rich styling.',
      inputSchema: {
        type: 'object',
        required: ['kind', 'data', 'x', 'series'],
        properties: {
          kind: { type: 'string', enum: ['bar', 'line'], description: 'Chart kind' },
          data: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Rows' },
          x: { type: 'object', required: ['key'], properties: { key: { type: 'string' } } },
          series: { type: 'array', items: { type: 'object' } },
        },
      },
    },
    { name: 'recall_memory', description: 'List saved facts.', inputSchema: { type: 'object', properties: {} } },
    { name: 'search_chat_history', description: 'Search past chats.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    { name: 'remember', description: 'Save a fact.', inputSchema: { type: 'object', properties: { fact: { type: 'string' } }, required: ['fact'] } },
    { name: 'show_html', description: 'Render interactive HTML.', inputSchema: { type: 'object', properties: { html: { type: 'string' } }, required: ['html'] } },
  ];

  // Compact durango_chat handler lists compact summaries + load_tools and validates on call.
  const executed = [];
  const compactChat = createOrionMcpBridgeHandler({
    botTools: true,
    serverName: 'durango_chat',
    compactTools: true,
    callOrion: async (tool, args) => {
      if (tool === '__tools') return { ok: true, text: '', tools: sampleChatTools };
      executed.push({ tool, args });
      return { ok: true, text: JSON.stringify({ ok: true, tool }) };
    },
  });
  const initRes = await compactChat.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initRes.result.serverInfo.name, 'durango_chat');
  const listRes = await compactChat.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const listedNames = listRes.result.tools.map((t) => t.name);
  assert.equal(listedNames[0], 'load_tools');
  assert.ok(listedNames.includes('show_chart'));
  const compactChart = listRes.result.tools.find((t) => t.name === 'show_chart');
  assert.equal(compactChart.inputSchema.required, undefined);
  assert.equal(compactChart.inputSchema.properties.kind.enum, undefined);

  // load_tools handles mcp__durango_chat__ prefix and returns full schema.
  const loadRes = await compactChat.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'load_tools', arguments: { tools: ['mcp__durango_chat__show_chart'] } },
  });
  assert.equal(loadRes.result.isError, false);
  assert.ok(loadRes.result.content[0].text.includes('"enum"'));

  // Missing required arguments on direct call returns validation error without executing server tool.
  const badChart = await compactChat.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'show_chart', arguments: { kind: 'bar' } },
  });
  assert.equal(badChart.result.isError, true);
  assert.equal(executed.length, 0);

  // Valid simple call executes immediately.
  const timeRes = await compactChat.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'get_current_time', arguments: {} },
  });
  assert.equal(timeRes.result.isError, false);
  assert.equal(executed.length, 1);

  // Default botTools handler (durango_bot) stays full/uncompacted unless opted in.
  const fullBot = createOrionMcpBridgeHandler({
    botTools: true,
    callOrion: async (tool) => (tool === '__tools' ? { ok: true, text: '', tools: sampleChatTools } : { ok: true, text: 'ok' }),
  });
  const botList = await fullBot.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.equal(botList.result.tools.some((t) => t.name === 'load_tools'), false);
  assert.deepEqual(botList.result.tools.find((t) => t.name === 'show_chart').inputSchema.required, ['kind', 'data', 'x', 'series']);

  // Orion bridge honors excludeTools to avoid duplicate memory/chat/show_html schemas while keeping read_chat.
  const excluded = overlappingOrionToolsForChat(sampleChatTools);
  assert.deepEqual(excluded.sort(), ['recall_memory', 'remember', 'search_chats', 'show_html']);
  const orionHandler = createOrionMcpBridgeHandler({
    excludeTools: excluded,
    compactTools: true,
    callOrion: async () => ({ ok: true, text: '', tools: [] }),
  });
  const orionList = await orionHandler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const orionNames = orionList.result.tools.map((t) => t.name);
  for (const name of excluded) assert.equal(orionNames.includes(name), false);
  assert.ok(orionNames.includes('read_chat'));

  // runChatInferenceTurn passes excludeTools to registerOrionMcp and providerId to registerChatTools.
  let seenOrionExclude = null;
  let seenChatProvider = null;
  const fakeSdk = {
    query: () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'result', subtype: 'success', is_error: false, result: 'Lean!', session_id: 'cl_lean_1' };
      },
      close() {},
    }),
  };
  const leanRes = await runChatInferenceTurn({
    provider: 'claude',
    modelId: 'claude-opus-5-5',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'cl_lean_thread',
    workDir: '/tmp',
    tools: sampleChatTools,
    callServerTool: async () => ({ ok: true, text: '{}' }),
    registerOrionMcp: async ({ excludeTools }) => {
      seenOrionExclude = excludeTools;
      return { name: 'orion', command: 'node', args: ['shim.js'], release: () => {} };
    },
    registerChatTools: async ({ providerId }) => {
      seenChatProvider = providerId;
      return { name: 'durango_chat', command: 'node', args: ['shim.js'], release: () => {} };
    },
    messages: [{ role: 'user', content: 'Hi' }],
    loadClaudeSdk: async () => fakeSdk,
  });
  assert.equal(leanRes.ok, true);
  assert.deepEqual([...seenOrionExclude].sort(), ['recall_memory', 'remember', 'search_chats', 'show_html']);
  assert.equal(seenChatProvider, 'claude');

  // describeServer emits concise instructions for durango_chat (used by Codex deferred MCP).
  const codexChat = createOrionMcpBridgeHandler({
    botTools: true,
    serverName: 'durango_chat',
    compactTools: false,
    describeServer: true,
    callOrion: async () => ({ ok: true, text: '', tools: sampleChatTools }),
  });
  const codexInit = await codexChat.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.ok(typeof codexInit.result.instructions === 'string' && codexInit.result.instructions.includes('Durango Chat'));
}

// 17. Worker 409 cancellation (progress & tool), timezone forwarding, reasoning omission, and finish starts_with safety
{
  const { DurangoError } = await import('../src/main/durango-client.js');
  const queued = [];
  const finishes = [];
  const progresses = [];
  let sawTimezone = null;
  let abortedFromProgress409 = false;
  let abortedFromTool409 = false;

  const client = {
    sendChatInferenceHeartbeat: async () => ({ ok: true, now: Date.now(), cancelledJobIds: [] }),
    reportChatInferenceOffline: async () => ({ ok: true }),
    claimChatInferenceJob: async () => {
      if (queued.length > 0) return { job: queued.shift() };
      await new Promise((r) => setTimeout(r, 25));
      return { job: null };
    },
    reportChatInferenceProgress: async (payload) => {
      progresses.push(payload);
      if (payload.jobId === 'job_409_progress') {
        throw new DurangoError('api', 'Stale lease or sequence.', { status: 409 });
      }
      return { ok: true, cancelled: false };
    },
    callChatInferenceTool: async (payload) => {
      if (payload.jobId === 'job_409_tool') {
        throw new DurangoError('api', 'Stale lease.', { status: 409 });
      }
      return { ok: true, result: '{"ok":true}' };
    },
    finishChatInferenceJob: async (payload) => {
      finishes.push(payload);
      return { ok: true };
    },
  };

  const worker = createChatInferenceWorker({
    client,
    getMachineId: () => 'mach_409',
    isSignedIn: async () => true,
    listModels: async () => [
      { id: 'codex:gpt-6.3-astra', slug: 'gpt-6.3-astra', label: 'Astra', providerId: 'codex', available: true },
    ],
    heartbeatMs: 60_000,
    progressThrottleMs: 10,
    finishRetryDelaysMs: [0],
    runTurn: async ({ jobId, timezone, onProgress, callServerTool, signal }) => {
      if (jobId === 'job_409_progress') {
        onProgress({ text: 'Streaming...', reasoning: 'Hidden thoughts' });
        await waitFor(() => signal.aborted, 500);
        abortedFromProgress409 = signal.aborted;
        return { ok: false, cancelled: true };
      }
      if (jobId === 'job_409_tool') {
        await callServerTool('get_current_time', {});
        abortedFromTool409 = signal.aborted;
        return { ok: false, cancelled: signal.aborted };
      }
      sawTimezone = timezone;
      onProgress({ text: 'Prefix streamed text', reasoning: 'Long hidden reasoning' });
      await new Promise((r) => setTimeout(r, 25));
      // Return a shorter string to verify worker preserves monotonic starts_with(latestText).
      return { ok: true, text: 'Shorter', reasoning: 'Long hidden reasoning' };
    },
  });

  queued.push(
    {
      jobId: 'job_409_progress',
      leaseId: 'l1',
      provider: 'codex',
      modelId: 'gpt-6.3-astra',
      promptPayload: JSON.stringify({ version: 2, messages: [{ role: 'user', content: 'hi' }] }),
      attempt: 1,
    },
    {
      jobId: 'job_409_tool',
      leaseId: 'l2',
      provider: 'codex',
      modelId: 'gpt-6.3-astra',
      promptPayload: JSON.stringify({ version: 2, messages: [{ role: 'user', content: 'time?' }] }),
      attempt: 1,
    },
    {
      jobId: 'job_tz_and_monotonic',
      leaseId: 'l3',
      provider: 'codex',
      modelId: 'gpt-6.3-astra',
      promptPayload: JSON.stringify({
        version: 2,
        timezone: 'Australia/Sydney',
        messages: [{ role: 'user', content: "What's on for today?" }],
      }),
      attempt: 1,
    }
  );

  worker.accountChanged(true);
  worker.configure({ enabled: true, allowedProviders: { codex: true } });
  await waitFor(() => finishes.length >= 3, 3_000);
  worker.stop();

  assert.equal(abortedFromProgress409, true);
  assert.equal(abortedFromTool409, true);
  assert.equal(sawTimezone, 'Australia/Sydney');
  const tzProgress = progresses.find((p) => p.jobId === 'job_tz_and_monotonic');
  assert.equal(tzProgress?.reasoning, undefined, 'unused reasoning must not be uploaded by default');
  const tzFinish = finishes.find((f) => f.jobId === 'job_tz_and_monotonic');
  assert.equal(tzFinish.ok, true);
  assert.equal(tzFinish.text, 'Prefix streamed text');
  assert.equal(tzFinish.reasoning, undefined);
}

// 18. Warm Codex app-server reuse, HTTP transport stdio fallback, systemHash invalidation,
//     persistent warm-session attachments, cap placeholders, and 24-step sliding activity window
{
  const sessions = createChatInferenceSessionStore();
  let spawnCalls = 0;
  let leaseReleased = 0;
  let rememberedSession = null;
  let sawDeveloperInstructions = null;
  let startAttempts = 0;
  let fallbackUsedStdio = false;
  let savedPdfTurn1 = null;

  const makeWarmChild = () =>
    createFakeRpcChild((msg, send) => {
      if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
      if (msg.method === 'thread/start') {
        startAttempts += 1;
        sawDeveloperInstructions = msg.params.developerInstructions;
        if (startAttempts === 1) {
          return send({
            id: msg.id,
            error: { code: -32602, message: 'invalid transport for mcp_servers.orion' },
          });
        }
        fallbackUsedStdio = Boolean(msg.params.config?.['mcp_servers.orion.command']);
        return send({ id: msg.id, result: { thread: { id: 'cx_warm_1' } } });
      }
      if (msg.method === 'thread/resume') {
        return send({ id: msg.id, result: { thread: { id: 'cx_warm_1' } } });
      }
      if (msg.method === 'turn/start') {
        const text = msg.params.input[0]?.text ?? '';
        const pdfMatch = /saved at ([^)]+notes\.pdf)/.exec(text);
        if (pdfMatch) savedPdfTurn1 = pdfMatch[1];
        send({ id: msg.id, result: { turn: { id: 'turn_w1' } } });
        // Emit 28 tool calls to verify sliding 24-step window preserves the newest steps + input.
        for (let i = 1; i <= 28; i += 1) {
          send({
            method: 'item/started',
            params: {
              threadId: 'cx_warm_1',
              item: { id: `step_${i}`, type: 'mcpToolCall', tool: `tool_${i}`, arguments: { query: `q${i}` } },
            },
          });
          send({
            method: 'item/completed',
            params: {
              threadId: 'cx_warm_1',
              item: { id: `step_${i}`, type: 'mcpToolCall', tool: `tool_${i}`, status: 'completed' },
            },
          });
        }
        send({ method: 'item/agentMessage/delta', params: { threadId: 'cx_warm_1', delta: 'Warm reply' } });
        send({ method: 'turn/completed', params: { threadId: 'cx_warm_1', turn: { id: 'turn_w1', status: 'completed' } } });
      }
    });

  const turn1 = await runChatInferenceTurn({
    provider: 'codex',
    modelId: 'gpt-6.3-astra',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'warm_thread_1',
    timezone: 'Australia/Sydney',
    workDir: '/tmp',
    sessions,
    registerOrionMcp: async () => ({
      name: 'orion',
      httpUrl: 'http://127.0.0.1:9999/mcp',
      httpHeaders: [{ name: 'Authorization', value: 'Bearer tok' }],
      command: 'node',
      args: ['shim.js'],
      onDemandAppNames: ['calendar', 'futuremail'],
      release: () => {},
    }),
    acquireCodexAppServer: async () => ({
      persistent: true,
      child: makeWarmChild(),
      rememberSession: (id) => { rememberedSession = id; },
      release: () => { leaseReleased += 1; },
    }),
    spawnProcess: () => {
      spawnCalls += 1;
      return makeWarmChild();
    },
    messages: [
      { role: 'system', content: 'Original system prompt' },
      {
        role: 'user',
        content: [
          { type: 'text', text: "What's on for today?" },
          { type: 'file', file: { filename: 'notes.pdf', file_data: 'data:application/pdf;base64,JVBERi0xLjQK' } },
        ],
      },
    ],
  });

  assert.equal(turn1.ok, true);
  assert.equal(spawnCalls, 0, 'warm codex app-server lease must avoid cold spawn');
  assert.equal(leaseReleased, 1);
  assert.equal(rememberedSession, 'cx_warm_1');
  assert.equal(fallbackUsedStdio, true, 'must retry with stdio on Codex invalid transport error');
  assert.ok(sawDeveloperInstructions.includes('Australia/Sydney'));
  assert.ok(sawDeveloperInstructions.includes('calendar, futuremail'));
  assert.equal(turn1.activity.length, 24);
  assert.equal(turn1.activity[0].id, 'step_5');
  assert.equal(turn1.activity[23].id, 'step_28');
  assert.equal(turn1.activity[23].input, 'q28');
  assert.ok(savedPdfTurn1 && fs.existsSync(savedPdfTurn1), 'warm-session PDF must stay readable for follow-up turns');

  // Changing systemPrompt invalidates the warm session instead of silently reusing stale instructions.
  const staleLookup = sessions.lookup({
    threadId: 'warm_thread_1',
    provider: 'codex',
    modelSlug: 'gpt-6.3-astra',
    accessMode: 'full-access',
    turns: [
      { role: 'user', content: "What's on for today?" },
      { role: 'assistant', content: 'Warm reply' },
      { role: 'user', content: 'Follow up' },
    ],
    systemPrompt: 'Edited system prompt',
  });
  assert.equal(staleLookup, null);

  // Clearing the session cleans up the persisted attachment scratch directory.
  sessions.clear();
  await waitFor(() => !fs.existsSync(savedPdfTurn1), 2_000);
}

// 19. Review regression suite:
//     (a) Focused memoryExcerpts preserves prompt framing and warm-session resume across Turn 1 -> Turn 2
//     (b) Shared attachmentsDir namespaces per-turn files (no Turn 2 overwrite of Turn 1 same-named file)
//     (c) Warm-session resume fallback re-materializes all turns without deleting active files mid-turn
//     (d) Grok & sessionId-less Claude multimodal turns do not leak /tmp/durango-chat-att-* directories
//     (e) Persistent Codex app-server awaits turn/interrupt before closing/releasing lease on abort
//     (f) Claude UI efforts (ultracode/ultrathink), read-only Orion parity, and assistant tool_use input
{
  const sessions = createChatInferenceSessionStore();
  const pdfA = `data:application/pdf;base64,${Buffer.from('PDF-TURN-1-CONTENT').toString('base64')}`;
  const pdfB = `data:application/pdf;base64,${Buffer.from('PDF-TURN-2-CONTENT').toString('base64')}`;

  // (a) + (b) Focused memoryExcerpts + per-turn attachment collision avoidance on warm resume
  const codexPrompts = [];
  let codexResumeHits = 0;
  let turn1SavedPath = null;
  let turn2SavedPath = null;
  let shouldFailResume = false;
  let fallbackPromptSeen = null;
  let fallbackFilesExistedDuringTurn = false;

  const spawnCodexReg = () =>
    createFakeRpcChild((msg, send) => {
      if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
      if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: `cx_reg_${codexPrompts.length + 1}` } } });
      if (msg.method === 'thread/resume') {
        if (shouldFailResume) {
          return send({ id: msg.id, error: { code: -32000, message: 'session expired' } });
        }
        codexResumeHits += 1;
        return send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
      }
      if (msg.method === 'turn/start') {
        const text = msg.params.input[0]?.text ?? '';
        codexPrompts.push(text);
        if (shouldFailResume) {
          fallbackPromptSeen = text;
          const allPaths = [...text.matchAll(/saved at ([^)]+notes\.pdf)/g)].map((m) => m[1]);
          fallbackFilesExistedDuringTurn =
            allPaths.length === 2 &&
            allPaths[0] !== allPaths[1] &&
            allPaths.every((p) => fs.existsSync(p)) &&
            fs.readFileSync(allPaths[0], 'utf8') === 'PDF-TURN-1-CONTENT' &&
            fs.readFileSync(allPaths[1], 'utf8') === 'PDF-TURN-2-CONTENT';
        } else {
          const match = /saved at ([^)]+notes\.pdf)/.exec(text);
          if (match) {
            if (!turn1SavedPath) turn1SavedPath = match[1];
            else turn2SavedPath = match[1];
          }
        }
        send({ id: msg.id, result: { turn: { id: 'turn_reg' } } });
        send({ method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, delta: `Reply ${codexPrompts.length}` } });
        send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: 'turn_reg', status: 'completed' } } });
      }
    });

  const regT1 = await runChatInferenceTurn({
    provider: 'codex',
    modelId: 'gpt-6.3-astra',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'reg_thread_1',
    workDir: '/tmp',
    sessions,
    memoryExcerpts: ['Migrated billing pipeline to Postgres.'],
    messages: [
      { role: 'system', content: 'Core memory: prefers concise answers.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'First question about billing?' },
          { type: 'file', file: { filename: 'notes.pdf', file_data: pdfA } },
        ],
      },
    ],
    spawnProcess: spawnCodexReg,
  });
  assert.equal(regT1.ok, true);
  assert.ok(codexPrompts[0].includes('Saved memory excerpts for reference only.'));
  assert.ok(
    codexPrompts[0].indexOf('Saved memory excerpts for reference only.') <
      codexPrompts[0].indexOf('First question about billing?'),
    'memory excerpts must precede the actual user question instead of replacing it'
  );
  assert.ok(turn1SavedPath && fs.existsSync(turn1SavedPath));

  // Turn 2 with a same-named notes.pdf AND different memoryExcerpts must hit warm resume and not overwrite Turn 1's file.
  const regT2 = await runChatInferenceTurn({
    provider: 'codex',
    modelId: 'gpt-6.3-astra',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'reg_thread_1',
    workDir: '/tmp',
    sessions,
    memoryExcerpts: ['Follow-up episode excerpt.'],
    messages: [
      { role: 'system', content: 'Core memory: prefers concise answers.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'First question about billing?' },
          { type: 'file', file: { filename: 'notes.pdf', file_data: pdfA } },
        ],
      },
      { role: 'assistant', content: 'Reply 1' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Second question comparing both PDFs?' },
          { type: 'file', file: { filename: 'notes.pdf', file_data: pdfB } },
        ],
      },
    ],
    spawnProcess: spawnCodexReg,
  });
  assert.equal(regT2.ok, true);
  assert.equal(codexResumeHits, 1, 'focused memoryExcerpts must not bust warm-session resume on Turn 2');
  assert.ok(turn2SavedPath && turn2SavedPath !== turn1SavedPath, 'Turn 2 same-named attachment must not collide with Turn 1');
  assert.equal(fs.readFileSync(turn1SavedPath, 'utf8'), 'PDF-TURN-1-CONTENT');
  assert.equal(fs.readFileSync(turn2SavedPath, 'utf8'), 'PDF-TURN-2-CONTENT');
  assert.ok(
    codexPrompts[1].indexOf('Follow-up episode excerpt.') <
      codexPrompts[1].indexOf('Second question comparing both PDFs?')
  );

  // (c) Turn 3 where warm resume fails -> fallback re-materializes BOTH earlier attachments into fresh dir,
  //     and cleans up the superseded warm dir only after the fallback turn finishes.
  const oldWarmDir = path.dirname(path.dirname(turn1SavedPath));
  shouldFailResume = true;
  const regT3 = await runChatInferenceTurn({
    provider: 'codex',
    modelId: 'gpt-6.3-astra',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'reg_thread_1',
    workDir: '/tmp',
    sessions,
    messages: [
      { role: 'system', content: 'Core memory: prefers concise answers.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'First question about billing?' },
          { type: 'file', file: { filename: 'notes.pdf', file_data: pdfA } },
        ],
      },
      { role: 'assistant', content: 'Reply 1' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Second question comparing both PDFs?' },
          { type: 'file', file: { filename: 'notes.pdf', file_data: pdfB } },
        ],
      },
      { role: 'assistant', content: 'Reply 2' },
      { role: 'user', content: 'Third question after expired resume' },
    ],
    spawnProcess: spawnCodexReg,
  });
  assert.equal(regT3.ok, true);
  assert.equal(fallbackFilesExistedDuringTurn, true, 'resume fallback must preserve and re-materialize all attachment paths');
  assert.ok(fallbackPromptSeen?.includes('Third question after expired resume'));
  assert.equal(fs.existsSync(oldWarmDir), false, 'superseded warm attachment directory must be removed after fallback completes');
  sessions.clear();

  // (d) Grok multimodal turns do not leak /tmp/durango-chat-att-* directories.
  let grokAttachmentPath = null;
  const grokRes = await runChatInferenceTurn({
    provider: 'grok',
    modelId: 'grok-4',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'grok_att_thread',
    workDir: '/tmp',
    sessions,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect this file' },
          { type: 'file', file: { filename: 'grok.pdf', file_data: pdfA } },
        ],
      },
    ],
    spawnProcess: () =>
      createFakeRpcChild((msg, send) => {
        if (msg.method === 'initialize') return send({ id: msg.id, result: { agentCapabilities: {} } });
        if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 'grok_s1' } });
        if (msg.method === 'session/set_mode') return send({ id: msg.id, result: {} });
        if (msg.method === 'session/prompt') {
          const text = msg.params.prompt?.[0]?.text ?? '';
          const m = /saved at ([^)]+grok\.pdf)/.exec(text);
          if (m) grokAttachmentPath = m[1];
          send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Grok ok' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        }
      }),
  });
  assert.equal(grokRes.ok, true);
  assert.ok(grokAttachmentPath);
  assert.equal(fs.existsSync(grokAttachmentPath), false, 'Grok attachment scratch file must be cleaned up');

  // (e) Persistent Codex app-server awaits turn/interrupt before releasing the lease on abort.
  const abortEvents = [];
  const abortController = new AbortController();
  const persistentAbortChild = createFakeRpcChild((msg, send) => {
    if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
    if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'cx_abort_1' } } });
    if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn_abort_1' } } });
      setTimeout(() => abortController.abort(), 15);
      return;
    }
    if (msg.method === 'turn/interrupt') {
      abortEvents.push(`interrupt:${msg.params.turnId}`);
      setTimeout(() => send({ id: msg.id, result: {} }), 20);
    }
  });
  const abortRes = await runChatInferenceTurn({
    provider: 'codex',
    modelId: 'gpt-6.3-astra',
    accessMode: 'full-access',
    isolatedTextOnly: false,
    threadId: 'abort_thread_1',
    workDir: '/tmp',
    signal: abortController.signal,
    acquireCodexAppServer: async () => ({
      persistent: true,
      child: persistentAbortChild,
      rememberSession: () => {},
      release: () => { abortEvents.push('release'); },
    }),
    spawnProcess: () => persistentAbortChild,
    messages: [{ role: 'user', content: 'Long running task' }],
  });
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.cancelled, true);
  assert.deepEqual(abortEvents, ['interrupt:turn_abort_1', 'release']);

  // (f) Claude UI efforts (ultracode/ultrathink), read-only Orion parity, read-only hint gating,
  //     and assistant tool_use input extraction.
  let claudeCaptured = null;
  let claudeProgressSnapshots = [];
  const claudeUiSdk = {
    query: ({ prompt, options }) => {
      claudeCaptured = { prompt, options };
      return {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'stream_event',
            event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu_1', name: 'mcp__durango_chat__read_note', input: {} } },
          };
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'tool_use', id: 'tu_1', name: 'mcp__durango_chat__read_note', input: { query: 'today' } }],
            },
          };
          yield {
            type: 'user',
            message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', is_error: false }] },
          };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'Done', session_id: 'cl_ui_1' };
        },
        close() {},
      };
    },
  };
  const claudeUiRes = await runChatInferenceTurn({
    provider: 'claude',
    modelId: 'claude-opus-5-6',
    reasoningEffort: 'ultracode',
    accessMode: 'read-only',
    isolatedTextOnly: false,
    threadId: 'cl_ui_thread',
    workDir: '/tmp',
    registerOrionMcp: async () => ({
      name: 'orion',
      command: 'node',
      args: ['orion.js'],
      onDemandAppNames: ['calendar', 'futuremail'],
      release: () => {},
    }),
    messages: [{ role: 'user', content: 'Check today' }],
    loadClaudeSdk: async () => claudeUiSdk,
    onProgress: (snap) => claudeProgressSnapshots.push(snap),
  });
  assert.equal(claudeUiRes.ok, true);
  assert.equal(claudeCaptured.options.effort, 'xhigh', 'ultracode must map to xhigh for Claude CLI');
  assert.equal(claudeCaptured.options.settings, JSON.stringify({ ultracode: true }));
  assert.equal(
    claudeCaptured.options.systemPrompt.append.includes('Connected local apps on orion MCP'),
    false,
    'read-only mode must not advertise blocked on-demand app tools'
  );
  const roOrionRead = await claudeCaptured.options.canUseTool('mcp__orion__read_chat', {}, {});
  assert.equal(roOrionRead.behavior, 'allow', 'read-only Claude should allow preapproved read-only Orion tools');
  const roOrionWrite = await claudeCaptured.options.canUseTool('mcp__orion__call_app_tool', {}, {});
  assert.equal(roOrionWrite.behavior, 'deny', 'read-only Claude must deny write/app Orion tools');
  assert.equal(claudeUiRes.activity?.[0]?.input, 'today', 'assistant block tool_use input must populate activity step');
}

// 20. Worker finish stops immediately on terminal auth errors (not_signed_in / account_changed)
//     and ignores duplicate activity/reasoning-only progress ticks when sendReasoning is false
{
  const { DurangoError } = await import('../src/main/durango-client.js');
  let finishAttempts = 0;
  let progressUploads = 0;
  const queued = [
    {
      jobId: 'job_auth_term',
      leaseId: 'l_auth',
      provider: 'codex',
      modelId: 'gpt-6.3-astra',
      promptPayload: JSON.stringify({
        version: 2,
        memoryExcerpts: ['Excerpt 1'],
        messages: [{ role: 'user', content: 'hello' }],
      }),
      attempt: 1,
    },
  ];
  let sawExcerpts = null;
  const worker = createChatInferenceWorker({
    client: {
      sendChatInferenceHeartbeat: async () => ({ ok: true, cancelledJobIds: [] }),
      reportChatInferenceOffline: async () => ({ ok: true }),
      claimChatInferenceJob: async () => {
        if (queued.length > 0) return { job: queued.shift() };
        await new Promise((r) => setTimeout(r, 25));
        return { job: null };
      },
      reportChatInferenceProgress: async () => {
        progressUploads += 1;
        return { ok: true, cancelled: false };
      },
      finishChatInferenceJob: async () => {
        finishAttempts += 1;
        throw new DurangoError('not_signed_in', 'Signed out');
      },
    },
    getMachineId: () => 'mach_auth_term',
    isSignedIn: async () => true,
    listModels: async () => [
      { id: 'codex:gpt-6.3-astra', slug: 'gpt-6.3-astra', label: 'Astra', providerId: 'codex', available: true },
    ],
    heartbeatMs: 60_000,
    progressThrottleMs: 5,
    finishRetryDelaysMs: [0, 5_000, 10_000],
    runTurn: async ({ memoryExcerpts, onProgress }) => {
      sawExcerpts = memoryExcerpts;
      const step = [{ id: 's1', name: 'read_note', status: 'running' }];
      onProgress({ text: '', reasoning: 'r1', activity: step });
      await new Promise((r) => setTimeout(r, 20));
      // Reasoning-only ticks with identical activity must not trigger additional progress uploads.
      onProgress({ text: '', reasoning: 'r1 r2', activity: [{ id: 's1', name: 'read_note', status: 'running' }] });
      onProgress({ text: '', reasoning: 'r1 r2 r3', activity: [{ id: 's1', name: 'read_note', status: 'running' }] });
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true, text: 'done' };
    },
  });
  worker.accountChanged(true);
  worker.configure({ enabled: true, allowedProviders: { codex: true } });
  await waitFor(() => finishAttempts >= 1, 2_000);
  await new Promise((r) => setTimeout(r, 40));
  worker.stop();
  assert.deepEqual(sawExcerpts, ['Excerpt 1']);
  assert.equal(finishAttempts, 1, 'not_signed_in must fail fast without retrying finish');
  assert.equal(progressUploads, 1, 'duplicate activity + hidden reasoning ticks must not upload redundant progress');
}

console.log('chat inference worker & harness tests passed');
