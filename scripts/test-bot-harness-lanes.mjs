// Bot replies on this machine's other harnesses (src/main/bot-harness-lanes.js
// and bot-harness-models.js): Codex app-server, ACP (Antigravity, Grok) and
// Muse exec, each faked as a child process speaking its protocol. Covers the
// model mapping and presence, the bot tools' MCP hand-off, streamed messages,
// mid-turn steering, pre-finish inbox folding, kept sessions and resume, and
// the fallback to the next place.
//
//   node --no-warnings scripts/test-bot-harness-lanes.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';

import {
  BOT_LOCAL_CLAUDE_WILDCARD,
  availableLocalBotProviders,
  durangoIdForHarnessModel,
  grokOrMuseBotEffort,
  harnessModelFor,
  isBotProviderAllowed,
  localBotModelHarnesses,
  localBotModelIds,
  normalizeAllowedBotProviders,
} from '../src/main/bot-harness-models.js';
import {
  BOT_HARNESS_CONNECTORS_NOTE,
  HarnessError,
  botInstructionsBlock,
  createAcpBotHarness,
  createCodexBotHarness,
  createHarnessLaneRunner,
  createMuseBotHarness,
  createWarmHarnessProcesses,
  effectiveLaneAccessMode,
  isApiErrorAnswer,
  isApiLimitError,
  isHarnessUnavailableError,
  warmHarnessPoolKey,
} from '../src/main/bot-harness-lanes.js';
import {
  isUtilityOneShotModelAllowed,
  resolveUtilityOneShotModel,
  runDirectGeminiApiOneShot,
} from '../src/main/utility-one-shot.js';
import { activeHarnessCooldowns, computeBotQuotaHealth } from '../src/main/bot-quota-health.js';
import { createDispatchRendererCommandRequester } from '../src/main/headless-dispatch.js';
import { BOT_FINAL_INBOX_HEADER, BOT_INBOX_HEADER, createBotSessionStore, loadableAppsNote, presenceOf } from '../src/main/bot-replies.js';
import { normalizeBotLane } from '../src/main/durango-client.js';
import { mergeDesktopBotModelCatalog } from '../src/main/bot-models.js';

const require = createRequire(import.meta.url);
const { createOrionMcpBridgeHandler } = require('../src/mcp-bridge-shim.cjs');

const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'durango-bot-harness-'));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
const test = async (name, fn) => {
  try {
    await fn();
    console.log(`ok  ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${name}\n${error?.stack ?? error}`);
  }
};

// --- a fake harness process --------------------------------------------------------
// `serve(message, peer)` sees every JSON line the client writes; peer.send()
// writes a line back (a response, a notification or a request).
const fakeChild = (serve) => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.killed = false;
  const peer = {
    send: (message) => {
      if (!child.killed) child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    },
    reply: (message, result) => peer.send({ id: message.id, result }),
    fail: (message, error) => peer.send({ id: message.id, error }),
    exit: (code = 0) => {
      if (child.killed) return;
      child.killed = true;
      child.exitCode = code;
      child.emit('exit', code);
      child.emit('close', code);
    },
  };
  let buffer = '';
  child.stdin.on('data', (data) => {
    buffer += data.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim()) void serve(JSON.parse(line), peer);
    }
  });
  child.kill = () => peer.exit(null);
  return child;
};

const lane = (overrides = {}) => ({
  laneId: 'lane_1',
  botId: 'bot_1',
  botName: 'Helper',
  threadId: 'thread_1',
  replyMessageId: 'reply_1',
  model: null,
  modelId: 'openai/gpt-6.1-sol',
  reasoningEffort: 'high',
  systemPrompt: 'You are Helper, the person’s bot.',
  prompt: '',
  session: { history: [{ id: 'm1', seq: 1, role: 'user', text: 'Hi there' }], answering: [1], context: [] },
  tools: [{ name: 'web_search', description: 'Search the web', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
  heartbeatMs: 10_000,
  messages: true,
  attachments: [],
  threads: 'machine',
  ...overrides,
});

// The bot tools' MCP server, as registerBotToolsBridge hands it out (the call is kept for tests).
const fakeRegistry = () => {
  const registry = { registered: [], released: 0 };
  registry.register = async ({ tools, call, userServers = [] }) => {
    registry.registered.push({ tools, call, userServers });
    return {
      command: '/fake/electron',
      args: ['/fake/shim.cjs', '--socket', '/fake.sock', '--token', 'tok', '--bot-tools'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      release: () => {
        registry.released += 1;
      },
    };
  };
  return registry;
};

const ctxFor = ({ inbox = [], beforeFinish = [], tool = async () => ({ result: { ok: true } }) } = {}) => {
  const ctx = {
    updates: [],
    messages: [],
    calls: [],
    takes: [],
    accessMode: 'full-access',
    update: (state) => ctx.updates.push(state),
    takeInbox: async (options) => {
      ctx.takes.push(options ?? {});
      if (options?.beforeFinish) return beforeFinish.shift() ?? [];
      return inbox.shift() ?? [];
    },
    callTool: async (call) => {
      ctx.calls.push(call);
      return await tool(call);
    },
    sendMessage: async (message) => {
      ctx.messages.push(message);
      return true;
    },
  };
  return ctx;
};

const runnerFor = ({ harnesses, registry = fakeRegistry(), sessions = null, resolved, getMcpServers = null, onUnavailable = () => {} }) =>
  createHarnessLaneRunner({
    resolveModel: async (item) =>
      resolved ??
      (item.modelId === 'openai/gpt-6.1-sol'
        ? { providerId: 'codex', model: { slug: 'gpt-6.1-sol' }, effort: 'high' }
        : item.modelId === 'google/gemini-4-neon'
          ? { providerId: 'antigravity', model: { slug: 'gemini-4-neon', acpModelId: 'gemini-4-neon-high' }, effort: 'high' }
          : item.modelId === 'x-ai/grok-4.7'
            ? { providerId: 'grok', model: { slug: 'grok-4.7' }, effort: 'high' }
            : item.modelId === 'meta/muse-spark-1.3'
              ? { providerId: 'muse', model: { slug: 'muse-spark-1.3' }, effort: 'high' }
              : null),
    harnesses,
    registerTools: registry.register,
    botsDir: path.join(testRoot, 'bots'),
    getProjects: () => [{ name: 'durango', path: testRoot }],
    getMcpServers,
    sessions,
    onUnavailable,
    log: () => {},
  });

// --- a fake `codex app-server` -------------------------------------------------------
// script(turnIndex, text, api): what one turn does; api.delta / api.tool / api.callBotTool / api.complete.
const fakeCodex = ({ script, registry, onStart = () => {}, resumeError = null, initError = null } = {}) => {
  const seen = [];
  let turnIndex = 0;
  const spawned = [];
  const spawnProcess = (argv, options) => {
    spawned.push({ argv, options });
    let threadId = null;
    let turn = null;
    const child = fakeChild(async (message, peer) => {
      seen.push(message);
      const notify = (method, params) => peer.send({ method, params: { threadId, ...params } });
      if (message.method === 'initialize') return initError ? peer.fail(message, initError) : peer.reply(message, { userAgent: 'codex' });
      if (message.method === 'thread/start') {
        onStart(message.params);
        threadId = 'thr_fresh';
        return peer.reply(message, { thread: { id: threadId } });
      }
      if (message.method === 'thread/resume') {
        if (resumeError) return peer.fail(message, resumeError);
        threadId = message.params.threadId;
        return peer.reply(message, { thread: { id: threadId } });
      }
      if (message.method === 'turn/start') {
        const index = turnIndex++;
        const id = `turn_${index}`;
        turn = { id, steers: [] };
        peer.reply(message, { turn: { id } });
        notify('turn/started', { turn: { id } });
        let item = 0;
        const api = {
          turn,
          delta: (text) => {
            notify('item/started', { item: { type: 'agentMessage', id: `msg_${index}_${(item += 1)}` } });
            notify('item/agentMessage/delta', { itemId: `msg_${index}_${item}`, delta: text });
          },
          tool: async (name, run = async () => {}) => {
            const toolId = `tool_${index}_${(item += 1)}`;
            notify('item/started', { item: { type: 'mcpToolCall', id: toolId, server: 'durango_bot', tool: name } });
            await run();
            notify('item/completed', { item: { type: 'mcpToolCall', id: toolId } });
          },
          callBotTool: (name, args) => registry.registered.at(-1).call(name, args),
          usage: (inputTokens, outputTokens) => notify('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens, outputTokens, cachedInputTokens: 0 } } }),
          complete: (status = 'completed', error = null) => notify('turn/completed', { turn: { id, status, ...(error ? { error } : {}) } }),
        };
        await delay(1);
        await script(index, message.params.input[0].text, api);
        return;
      }
      if (message.method === 'turn/steer') {
        turn?.steers.push(message.params.input[0].text);
        return peer.reply(message, { turnId: message.params.expectedTurnId });
      }
      if (message.id !== undefined && message.method) peer.reply(message, {});
    });
    return child;
  };
  return { spawnProcess, seen, spawned, get turns() {
    return turnIndex;
  } };
};

// --- tests ---------------------------------------------------------------------------

await test('harness models map to Durango ids and back', () => {
  assert.equal(durangoIdForHarnessModel({ providerId: 'codex', slug: 'gpt-6.1-sol' }), 'openai/gpt-6.1-sol');
  assert.equal(durangoIdForHarnessModel({ providerId: 'antigravity', slug: 'gemini-4-neon' }), 'google/gemini-4-neon');
  // Antigravity also hosts Claude: those are Claude Code's.
  assert.equal(durangoIdForHarnessModel({ providerId: 'antigravity', slug: 'claude-opus-5-5' }), null);
  assert.equal(durangoIdForHarnessModel({ providerId: 'grok', slug: 'grok-4.7' }), 'x-ai/grok-4.7');
  assert.equal(durangoIdForHarnessModel({ providerId: 'muse', slug: 'muse-spark-1.3' }), 'meta/muse-spark-1.3');
  assert.equal(durangoIdForHarnessModel({ providerId: 'muse', slug: 'muse-wonder-1.0' }), 'meta/muse-wonder');
  assert.equal(durangoIdForHarnessModel({ providerId: 'kimi', slug: 'k3' }), null);
  const models = [
    { id: 'claude:claude-opus-5-5', providerId: 'claude', slug: 'claude-opus-5-5', available: true },
    { id: 'codex:gpt-6.1-sol', providerId: 'codex', slug: 'gpt-6.1-sol', available: true },
    { id: 'antigravity:gemini-4-neon', providerId: 'antigravity', slug: 'gemini-4-neon', available: true },
    { id: 'grok:grok-4.7', providerId: 'grok', slug: 'grok-4.7', available: false },
    { id: 'muse:muse-wonder-1.0', providerId: 'muse', slug: 'muse-wonder-1.0', available: true },
  ];
  assert.deepEqual(localBotModelIds(models), [BOT_LOCAL_CLAUDE_WILDCARD, 'google/gemini-4-neon', 'meta/muse-wonder', 'openai/gpt-6.1-sol']);
  // A harness that's down (signed out, a limit) isn't advertised.
  assert.deepEqual(localBotModelIds(models, { down: (id) => id === 'codex' }), [BOT_LOCAL_CLAUDE_WILDCARD, 'google/gemini-4-neon', 'meta/muse-wonder']);
  assert.equal(harnessModelFor(models, 'google/gemini-4-neon').providerId, 'antigravity');
  assert.equal(harnessModelFor(models, 'meta/muse-wonder').model.slug, 'muse-wonder-1.0');
  assert.equal(harnessModelFor(models, 'x-ai/grok-4.7'), null, 'not installed');
  assert.equal(harnessModelFor(models, 'anthropic/claude-opus-5.5'), null, 'Claude runs on Claude Code');
  assert.equal(localBotModelHarnesses(models).get('openai/gpt-6.1-sol'), 'Codex');
});

await test('the claim presence carries localModels and lanes keep their Durango modelId', () => {
  const presence = presenceOf({ name: 'Mac', projects: [], models: ['claude-opus-5-5'], localModels: [BOT_LOCAL_CLAUDE_WILDCARD, 'openai/gpt-6.1-sol'] });
  assert.deepEqual(presence.localModels, [BOT_LOCAL_CLAUDE_WILDCARD, 'openai/gpt-6.1-sol']);
  assert.equal('localModels' in presenceOf({ name: 'Mac', projects: [], models: [] }), false);
  assert.equal(normalizeBotLane({ laneId: 'l', botId: 'b', modelId: 'google/gemini-4-neon' }).modelId, 'google/gemini-4-neon');
  assert.equal(normalizeBotLane({ laneId: 'l', botId: 'b' }).modelId, null);
});

await test('the picker lists harness models as Local, with the harness that runs them', () => {
  const catalog = mergeDesktopBotModelCatalog({
    mode: 'durango',
    modelChoices: [
      { id: 'anthropic/claude-opus-5.5', label: 'Claude Opus 5.5', note: '', claude: true },
      { id: 'openai/gpt-6.1-sol', label: 'GPT-6.1 Sol', note: '', claude: false },
      { id: 'google/gemini-4-neon', label: 'Gemini 4 Neon', note: '', claude: false },
    ],
    modelCatalog: [{ id: 'x-ai/grok-4.7', label: 'Grok 4.7', note: '', claude: false }],
    localHarnessModels: new Map([['openai/gpt-6.1-sol', 'Codex'], ['google/gemini-4-neon', 'Antigravity']]),
  });
  const byId = Object.fromEntries(catalog.map((choice) => [choice.id, choice]));
  assert.equal(byId['anthropic/claude-opus-5.5'].local, true);
  assert.equal(byId['openai/gpt-6.1-sol'].local, true);
  assert.equal(byId['openai/gpt-6.1-sol'].localVia, 'Codex');
  assert.equal(byId['google/gemini-4-neon'].localVia, 'Antigravity');
  assert.equal(byId['x-ai/grok-4.7'].local, false, 'Grok not installed here: Cloud');
});

await test('the bridge shim in bot mode lists only the bot tools as durango_bot', async () => {
  const handler = createOrionMcpBridgeHandler({
    botTools: true,
    compactTools: true,
    callOrion: async (tool, args) =>
      tool === '__tools'
        ? { ok: true, text: '', tools: [{ name: 'web_search', description: 'Search', inputSchema: { type: 'object', properties: {} } }] }
        : { ok: true, text: `ran ${tool} ${JSON.stringify(args)}` },
  });
  const init = await handler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'durango_bot');
  const list = await handler.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((tool) => tool.name), ['web_search'], 'no spawn_subagent, no load_tools');
  const call = await handler.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'web_search', arguments: { q: 1 } } });
  assert.equal(call.result.content[0].text, 'ran web_search {"q":1}');
});

await test('codex: a reply streams as messages, bot tools run through MCP, the session is kept and resumed', async () => {
  const registry = fakeRegistry();
  let started = null;
  const codex = fakeCodex({
    registry,
    onStart: (params) => {
      started = params;
    },
    script: async (index, text, api) => {
      if (index === 0) {
        assert.match(text, /Hi there/);
        api.delta('On it, searching.');
        await api.tool('web_search', async () => {
          const result = await api.callBotTool('web_search', { query: 'weather' });
          assert.equal(result.ok, true);
        });
        api.delta('It is sunny.');
        api.usage(1200, 80);
        api.complete();
      } else {
        assert.doesNotMatch(text, /Hi there/, 'a kept session gets only what it has not seen');
        assert.match(text, /And tomorrow\?/);
        api.delta('Rain tomorrow.');
        api.complete();
      }
    },
  });
  const sessions = createBotSessionStore({ dir: path.join(testRoot, 'sessions-codex') });
  const runner = runnerFor({ harnesses: { codex: createCodexBotHarness({ spawnProcess: codex.spawnProcess }) }, registry, sessions });
  const ctx = ctxFor();
  const outcome = await runner(lane(), ctx);
  assert.equal(outcome.failure, undefined, outcome.failure);
  assert.equal(outcome.text, 'It is sunny.');
  assert.equal(outcome.sent, 1);
  assert.equal(outcome.modelId, 'openai/gpt-6.1-sol');
  assert.deepEqual(ctx.messages.map((message) => message.text), ['On it, searching.']);
  assert.equal(ctx.calls[0].name, 'web_search');
  assert.equal(ctx.calls[0].message, 0, 'the card goes on the message it was called with');
  assert.equal(started.model, 'gpt-6.1-sol');
  assert.equal(started.sandbox, 'danger-full-access');
  assert.match(started.developerInstructions, /You are Helper/);
  assert.equal(started.config['mcp_servers.durango_bot.command'], '/fake/electron');
  assert.equal(started.config['mcp_servers.durango_bot.default_tools_approval_mode'], 'approve');
  assert.equal(started.config.model_reasoning_effort, 'high');
  assert.deepEqual(registry.registered[0].tools.map((tool) => tool.name), ['web_search', 'attach_files']);
  assert.equal(registry.released, 1, 'the MCP server is released when the reply ends');
  assert.ok(ctx.updates.some((state) => state.activeTool === 'web_search'), 'the running tool shows');

  const second = await runner(
    lane({
      laneId: 'lane_2',
      replyMessageId: 'reply_2',
      session: {
        history: [
          { id: 'm1', seq: 1, role: 'user', text: 'Hi there' },
          { id: 'reply_1', seq: 2, role: 'assistant', text: 'It is sunny.' },
          { id: 'm3', seq: 3, role: 'user', text: 'And tomorrow?' },
        ],
        answering: [3],
        context: [],
      },
    }),
    ctxFor()
  );
  assert.equal(second.text, 'Rain tomorrow.');
  assert.ok(codex.seen.some((message) => message.method === 'thread/resume' && message.params.threadId === 'thr_fresh'), 'resumed the kept thread');
});

await test('codex: messages that arrive mid-turn are steered in; ones before the final answer get another turn', async () => {
  const registry = fakeRegistry();
  const codex = fakeCodex({
    registry,
    script: async (index, text, api) => {
      if (index === 0) {
        api.delta('Looking.');
        await api.tool('web_search', async () => {
          await delay(20);
        });
        await delay(30);
        assert.equal(api.turn.steers.length, 1, 'steered after the tool result');
        assert.ok(api.turn.steers[0].startsWith(BOT_INBOX_HEADER));
        assert.match(api.turn.steers[0], /also check Paris/);
        api.delta('Draft answer.');
        api.complete();
      } else {
        assert.ok(text.startsWith('(Bot inbox: arrived before your final answer'), 'the draft was replaced');
        assert.match(text, /one more thing/);
        api.delta('Final answer covering both.');
        api.complete();
      }
    },
  });
  const runner = runnerFor({ harnesses: { codex: createCodexBotHarness({ spawnProcess: codex.spawnProcess }) }, registry });
  const ctx = ctxFor({
    inbox: [[{ seq: 5, source: 'person', content: 'also check Paris' }]],
    beforeFinish: [[{ seq: 6, source: 'person', content: 'one more thing' }]],
  });
  const outcome = await runner(lane(), ctx);
  assert.equal(outcome.failure, undefined, outcome.failure);
  assert.equal(outcome.text, 'Final answer covering both.');
  assert.ok(!outcome.text.includes('Draft answer'));
  assert.ok(ctx.takes.some((options) => options.beforeFinish), 'checked the inbox before posting');
  assert.ok(BOT_FINAL_INBOX_HEADER.startsWith('(Bot inbox: arrived before your final answer'));
});

await test('codex: a broken kept session starts over fresh; signed out moves the reply elsewhere', async () => {
  const registry = fakeRegistry();
  const sessions = createBotSessionStore({ dir: path.join(testRoot, 'sessions-broken') });
  const ok = fakeCodex({ registry, script: async (_i, _t, api) => (api.delta('First.'), api.complete()) });
  await runnerFor({ harnesses: { codex: createCodexBotHarness({ spawnProcess: ok.spawnProcess }) }, registry, sessions })(lane(), ctxFor());
  const broken = fakeCodex({ registry, resumeError: { message: 'no rollout found for thread' }, script: async (_i, text, api) => (assert.match(text, /Hi there/), api.delta('Fresh.'), api.complete()) });
  const next = lane({
    laneId: 'lane_b',
    replyMessageId: 'reply_b',
    session: { history: [{ id: 'm1', seq: 1, role: 'user', text: 'Hi there' }, { id: 'reply_1', seq: 2, role: 'assistant', text: 'First.' }, { id: 'm3', seq: 3, role: 'user', text: 'Again' }], answering: [3], context: [] },
  });
  const outcome = await runnerFor({ harnesses: { codex: createCodexBotHarness({ spawnProcess: broken.spawnProcess }) }, registry, sessions })(next, ctxFor());
  assert.equal(outcome.text, 'Fresh.');
  assert.ok(broken.seen.some((message) => message.method === 'thread/start'), 'started a fresh thread');

  const down = [];
  const signedOut = fakeCodex({ registry, script: async (_i, _t, api) => api.complete('failed', { message: 'Not logged in. Run codex login.' }) });
  const failed = await runnerFor({
    harnesses: { codex: createCodexBotHarness({ spawnProcess: signedOut.spawnProcess }) },
    registry,
    onUnavailable: (provider, reason) => down.push([provider, reason]),
  })(lane(), ctxFor());
  assert.equal(failed.retryElsewhere, true);
  assert.match(failed.failure, /Not logged in/);
  assert.equal(down[0][0], 'codex', 'left out of the presence for a while');
});

await test('no harness here for the model, or the CLI is missing: the reply moves on', async () => {
  const runner = runnerFor({ harnesses: {}, resolved: null });
  const outcome = await runner(lane({ modelId: 'mistral/large' }), ctxFor());
  assert.equal(outcome.retryElsewhere, true);
  const missing = createCodexBotHarness({
    spawnProcess: () => {
      const child = fakeChild(() => {});
      setTimeout(() => child.emit('error', new Error('spawn codex ENOENT')), 1);
      return child;
    },
    handshakeTimeoutMs: 500,
  });
  const gone = await runnerFor({ harnesses: { codex: missing } })(lane(), ctxFor());
  assert.equal(gone.retryElsewhere, true);
  assert.ok(isHarnessUnavailableError('spawn codex ENOENT'));
  assert.ok(new HarnessError('x', { retryElsewhere: true }).retryElsewhere);
});

// --- ACP ----------------------------------------------------------------------------
const fakeAcp = ({ provider, caps = {}, onPrompt, registry, loadable = true }) => {
  const seen = [];
  const spawned = [];
  const spawnProcess = (argv, options) => {
    spawned.push({ argv, options });
    let prompts = [];
    const child = fakeChild(async (message, peer) => {
      seen.push(message);
      const update = (u) => peer.send({ method: 'session/update', params: { sessionId: 'ses_1', update: u } });
      if (message.method === 'initialize') return peer.reply(message, { protocolVersion: 1, agentCapabilities: caps });
      if (message.method === 'session/new') return peer.reply(message, { sessionId: 'ses_1' });
      if (message.method === 'session/resume') return caps.sessionCapabilities?.resume && loadable ? peer.reply(message, {}) : peer.fail(message, { message: 'no' });
      if (message.method === 'session/load') {
        if (!loadable) return peer.fail(message, { message: 'Session not found' });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED OLD TEXT' } });
        return peer.reply(message, {});
      }
      if (message.method === 'session/set_model') return peer.reply(message, {});
      if (message.method === 'session/prompt') {
        prompts.push(message);
        await onPrompt({ message, prompts, peer, update, callBotTool: (name, args) => registry.registered.at(-1).call(name, args) });
        return;
      }
      if (message.id !== undefined && message.method) peer.reply(message, {});
    });
    return child;
  };
  return { spawnProcess, seen, spawned };
};

await test('antigravity over ACP: instructions via its advertised systemPrompt extension, MCP in session/new, set_model, streamed tools', async () => {
  const registry = fakeRegistry();
  const agy = fakeAcp({
    provider: 'antigravity',
    registry,
    caps: { loadSession: true, sessionCapabilities: { resume: {}, additionalDirectories: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } },
    onPrompt: async ({ message, peer, update, callBotTool }) => {
      assert.ok(!message.params.prompt[0].text.includes('<bot_instructions>'), 'instructions went in natively');
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking.' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run mcp_durango_bot_web_search', status: 'in_progress' });
      await callBotTool('web_search', { query: 'x' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done: 42.' } });
      peer.reply(message, { stopReason: 'end_turn', usage: { inputTokens: 900, outputTokens: 20, cachedReadTokens: 400, totalTokens: 920 } });
    },
  });
  const ctx = ctxFor();
  const outcome = await runnerFor({ harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess: agy.spawnProcess }) }, registry })(
    lane({ modelId: 'google/gemini-4-neon' }),
    ctx
  );
  assert.equal(outcome.failure, undefined, outcome.failure);
  assert.equal(outcome.text, 'Done: 42.');
  assert.deepEqual(ctx.messages.map((m) => m.text), ['Checking.']);
  assert.deepEqual(agy.spawned[0].argv, ['agy', 'acp', '--process-per-session', '--dangerously-skip-permissions']);
  const created = agy.seen.find((m) => m.method === 'session/new').params;
  assert.match(created._meta.antigravity.systemPrompt.append, /You are Helper/);
  assert.deepEqual(created.mcpServers[0], { name: 'durango_bot', command: '/fake/electron', args: ['/fake/shim.cjs', '--socket', '/fake.sock', '--token', 'tok', '--bot-tools'], env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] });
  assert.deepEqual(created.additionalDirectories, [testRoot]);
  assert.equal(agy.seen.find((m) => m.method === 'session/set_model').params.modelId, 'gemini-4-neon-high');
  assert.equal(outcome.usage.cacheRead, 400);
  // Only ACP methods: nothing else was ever sent (including graceful session/close before exit).
  assert.deepEqual([...new Set(agy.seen.filter((m) => m.method).map((m) => m.method))].sort(), ['initialize', 'session/close', 'session/new', 'session/prompt', 'session/set_model']);
  assert.deepEqual(agy.seen.find((m) => m.method === 'session/close')?.params, { sessionId: 'ses_1' });
});

await test('antigravity over ACP: uses direct HTTP MCP when mcpCapabilities.http is advertised via --process-per-session', async () => {
  const baseRegistry = fakeRegistry();
  const registry = {
    ...baseRegistry,
    register: async (opts) => {
      const base = await baseRegistry.register(opts);
      return {
        ...base,
        httpUrl: 'http://127.0.0.1:43210/mcp',
        httpHeaders: [{ name: 'Authorization', value: 'Bearer bot-tok' }],
      };
    },
  };
  const agy = fakeAcp({
    provider: 'antigravity',
    registry,
    caps: {
      mcpCapabilities: { http: true },
      _meta: { antigravity: { systemPrompt: { append: true } } },
    },
    onPrompt: async ({ message, peer, update }) => {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HTTP MCP ready.' } });
      peer.reply(message, { stopReason: 'end_turn' });
    },
  });
  const outcome = await runnerFor({
    harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess: agy.spawnProcess }) },
    registry,
  })(lane({ modelId: 'google/gemini-4-neon' }), ctxFor());
  assert.equal(outcome.failure, undefined, outcome.failure);
  assert.equal(outcome.text, 'HTTP MCP ready.');
  assert.deepEqual(agy.spawned[0].argv, ['agy', 'acp', '--process-per-session', '--dangerously-skip-permissions']);
  const created = agy.seen.find((m) => m.method === 'session/new').params;
  assert.deepEqual(created.mcpServers, [
    {
      type: 'http',
      name: 'durango_bot',
      url: 'http://127.0.0.1:43210/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer bot-tok' }],
    },
  ]);
  assert.deepEqual(agy.seen.find((m) => m.method === 'session/close')?.params, { sessionId: 'ses_1' });
});

await test('antigravity over ACP: setup failure after session/new sends session/close before closing peer', async () => {
  const registry = fakeRegistry();
  const seenMethods = [];
  const spawnProcess = () =>
    fakeChild(async (message, peer) => {
      seenMethods.push(message.method);
      if (message.method === 'initialize') return peer.reply(message, { protocolVersion: 1, agentCapabilities: {} });
      if (message.method === 'session/new') return peer.reply(message, { sessionId: 'ses_fail_setup' });
      if (message.method === 'session/set_model') return peer.fail(message, { message: 'bad model' });
      if (message.method === 'session/set_config_option') return peer.fail(message, { message: 'bad config' });
      if (message.method === 'session/close') return peer.reply(message, {});
    });
  const outcome = await runnerFor({
    harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess }) },
    registry,
  })(lane({ modelId: 'google/gemini-4-neon' }), ctxFor());
  assert.ok(outcome.failure, 'setup failure surfaces failure');
  assert.ok(seenMethods.includes('session/close'), `expected session/close on early setup failure, saw: ${seenMethods.join(', ')}`);
});

await test('antigravity: a message mid-turn goes in as a steer prompt; the newest prompt ends the turn', async () => {
  const registry = fakeRegistry();
  const agy = fakeAcp({
    provider: 'antigravity',
    registry,
    caps: { _meta: { antigravity: { systemPrompt: { append: true } } } },
    onPrompt: async ({ message, prompts, peer, update }) => {
      if (prompts.length === 1) {
        update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read file', status: 'in_progress' });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
        return; // answered when the steer arrives
      }
      assert.ok(message.params.prompt[0].text.startsWith(BOT_INBOX_HEADER));
      peer.reply(prompts[0], { stopReason: 'end_turn' });
      await delay(5);
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answered both.' } });
      peer.reply(message, { stopReason: 'end_turn' });
    },
  });
  const ctx = ctxFor({ inbox: [[{ seq: 9, source: 'person', content: 'and the other file' }]] });
  const outcome = await runnerFor({ harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess: agy.spawnProcess }) }, registry })(
    lane({ modelId: 'google/gemini-4-neon' }),
    ctx
  );
  assert.equal(outcome.failure, undefined, outcome.failure);
  assert.equal(outcome.text, 'Answered both.');
  assert.equal(agy.seen.filter((m) => m.method === 'session/prompt').length, 2);
});

await test('antigravity: an upstream error reported as the answer moves the reply (and marks agy down)', async () => {
  const registry = fakeRegistry();
  const down = [];
  const agy = fakeAcp({
    provider: 'antigravity',
    registry,
    caps: {},
    onPrompt: async ({ message, peer, update }) => {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Error 429, Message: Resource has been exhausted (reason:QUOTA_EXHAUSTED), Status: RESOURCE_EXHAUSTED' } });
      peer.reply(message, { stopReason: 'end_turn' });
    },
  });
  const outcome = await runnerFor({
    harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess: agy.spawnProcess }) },
    registry,
    onUnavailable: (provider) => down.push(provider),
  })(lane({ modelId: 'google/gemini-4-neon', messages: false }), { ...ctxFor(), sendMessage: undefined });
  assert.equal(outcome.retryElsewhere, true);
  assert.equal(outcome.text, '', 'the error line is never posted as the reply (Durango only moves a reply with no text)');
  assert.deepEqual(down, ['antigravity']);
});

await test('only a whole-segment agy error line counts as an API error (including after tool calls); prose about one does not', () => {
  assert.equal(isApiErrorAnswer('Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED'), true);
  assert.equal(isApiErrorAnswer('UNAVAILABLE (code 503): The model is overloaded.'), true);
  assert.equal(isApiErrorAnswer('The log shows reason:QUOTA_EXHAUSTED at 10:02, so the job hit its quota.'), false);
  assert.equal(isApiErrorAnswer('Here is what happened:\n\nError 429, Message: x, Status: RESOURCE_EXHAUSTED'), false, 'more than the error line');
  assert.equal(isApiErrorAnswer('Error 429, Message: x, Status: RESOURCE_EXHAUSTED', 1), true, 'trailing error segment after tool call is caught (R2)');
  assert.equal(isApiLimitError('Error 429, Message: x, Status: RESOURCE_EXHAUSTED'), true);
  assert.equal(isApiLimitError('INVALID_ARGUMENT (code 400): bad request'), false);
});

await test('antigravity: a reply that talks about a quota error is posted, not treated as one', async () => {
  const registry = fakeRegistry();
  const down = [];
  const agy = fakeAcp({
    provider: 'antigravity',
    registry,
    caps: {},
    onPrompt: async ({ message, peer, update }) => {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Your job failed with reason:QUOTA_EXHAUSTED; raise the quota.' } });
      peer.reply(message, { stopReason: 'end_turn' });
    },
  });
  const outcome = await runnerFor({ harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess: agy.spawnProcess }) }, registry, onUnavailable: (p) => down.push(p) })(
    lane({ modelId: 'google/gemini-4-neon' }),
    ctxFor()
  );
  assert.equal(outcome.failure, undefined);
  assert.match(outcome.text, /raise the quota/);
  assert.deepEqual(down, []);
});

await test('antigravity: a steer agy refuses, at once or later, folds its message into the final answer (nothing lost)', async () => {
  for (const late of [false, true]) {
    const registry = fakeRegistry();
    const agy = fakeAcp({
      provider: 'antigravity',
      registry,
      caps: {},
      onPrompt: async ({ message, prompts, peer, update }) => {
        const text = message.params.prompt[0].text;
        if (prompts.length === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', status: 'in_progress' });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
          return; // answered once the steer is dealt with
        }
        if (prompts.length === 2) {
          assert.ok(text.startsWith(BOT_INBOX_HEADER), 'the steer');
          if (late) {
            peer.reply(prompts[0], { stopReason: 'end_turn' });
            await delay(30);
          }
          peer.fail(message, { message: 'already processing' });
          if (!late) {
            await delay(5);
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Draft.' } });
            peer.reply(prompts[0], { stopReason: 'end_turn' });
          }
          return;
        }
        // The folded round: the person's message reaches the final answer.
        assert.match(text, /and the other file/);
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Both covered.' } });
        peer.reply(message, { stopReason: 'end_turn' });
      },
    });
    const ctx = ctxFor({ inbox: [[{ seq: 9, source: 'person', content: 'and the other file' }]] });
    const outcome = await runnerFor({ harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess: agy.spawnProcess }) }, registry })(
      lane({ modelId: 'google/gemini-4-neon' }),
      ctx
    );
    assert.equal(outcome.failure, undefined, `${late ? 'late' : 'immediate'}: ${outcome.failure}`);
    assert.equal(outcome.text, 'Both covered.');
    // The waiting message got the next round as it was; only that round's end checked the inbox.
    assert.equal(ctx.takes.filter((options) => options.beforeFinish).length, 1);
  }
});

await test('antigravity: its ask_question prompts are cancelled, never answered with option 1', async () => {
  const registry = fakeRegistry();
  const answers = [];
  const agy = fakeAcp({
    provider: 'antigravity',
    registry,
    caps: {},
    onPrompt: async ({ message, peer, update }) => {
      const ask = (id, toolCallId, options) =>
        new Promise((resolve) => {
          peer.onResponse = peer.onResponse ?? new Map();
          answers.push({ id, resolve });
          peer.send({ id, method: 'session/request_permission', params: { sessionId: 'ses_1', toolCall: { toolCallId }, options } });
        });
      peer.send({ id: 'q1', method: 'session/request_permission', params: { sessionId: 'ses_1', toolCall: { toolCallId: 'interaction_1', title: 'Which?' }, options: [{ optionId: 'a', name: 'Option A' }, { optionId: 'b', name: 'Option B' }] } });
      peer.send({ id: 'q2', method: 'session/request_permission', params: { sessionId: 'ses_1', toolCall: { toolCallId: 'call_2' }, options: [{ optionId: 'no', kind: 'reject_once', name: 'No' }, { optionId: 'yes', kind: 'allow_once', name: 'Yes' }] } });
      peer.send({ id: 'q3', method: 'session/request_permission', params: { sessionId: 'ses_1', toolCall: { toolCallId: 'call_3' }, options: [{ optionId: 'x', name: 'Something' }] } });
      await delay(30);
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Asked in my reply instead.' } });
      peer.reply(message, { stopReason: 'end_turn' });
    },
  });
  await runnerFor({ harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess: agy.spawnProcess }) }, registry })(lane({ modelId: 'google/gemini-4-neon' }), ctxFor());
  const replies = Object.fromEntries(agy.seen.filter((m) => m.id === 'q1' || m.id === 'q2' || m.id === 'q3').map((m) => [m.id, m.result.outcome]));
  assert.deepEqual(replies.q1, { outcome: 'cancelled' });
  assert.deepEqual(replies.q2, { outcome: 'selected', optionId: 'yes' });
  assert.deepEqual(replies.q3, { outcome: 'cancelled' }, 'no allow kind: not picked by position');
});

await test('antigravity: model and thinking level fall back to ACP config options', async () => {
  const registry = fakeRegistry();
  const seenConfig = [];
  const spawnProcess = (argv) =>
    fakeChild(async (message, peer) => {
      if (message.method === 'initialize') return peer.reply(message, { protocolVersion: 1, agentCapabilities: {} });
      if (message.method === 'session/new') return peer.reply(message, { sessionId: 's' });
      if (message.method === 'session/set_model') return peer.fail(message, { message: 'unknown model id' });
      if (message.method === 'session/set_config_option') {
        seenConfig.push(message.params);
        return peer.reply(message, { configOptions: [] });
      }
      if (message.method === 'session/prompt') {
        peer.send({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi.' } } } });
        return peer.reply(message, { stopReason: 'end_turn' });
      }
    });
  const outcome = await runnerFor({
    harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess }) },
    registry,
    resolved: { providerId: 'antigravity', model: { slug: 'gemini-4-neon', acpModelId: 'gemini-4-neon-xhigh', antigravityThoughtLevelValues: { xhigh: 'extra_high' } }, effort: 'xhigh' },
  })(lane({ modelId: 'google/gemini-4-neon' }), ctxFor());
  assert.equal(outcome.text, 'Hi.');
  assert.deepEqual(seenConfig, [
    { sessionId: 's', configId: 'model', value: 'gemini-4-neon' },
    { sessionId: 's', configId: 'thought_level', value: 'extra_high' },
  ]);
});

await test('a reply stopped while its harness starts never sends a prompt', async () => {
  const registry = fakeRegistry();
  const abort = new AbortController();
  const seen = [];
  const spawnProcess = () =>
    fakeChild(async (message, peer) => {
      seen.push(message.method);
      if (message.method === 'initialize') {
        abort.abort(); // stopped mid-handshake
        await delay(5);
        return peer.reply(message, { protocolVersion: 1, agentCapabilities: {} });
      }
      if (message.method === 'session/new') return peer.reply(message, { sessionId: 's' });
      if (message.method === 'session/prompt') return peer.reply(message, { stopReason: 'end_turn' });
    });
  const outcome = await runnerFor({ harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess }) }, registry })(
    lane({ modelId: 'google/gemini-4-neon' }),
    { ...ctxFor(), signal: abort.signal }
  );
  assert.equal(outcome.aborted, true);
  assert.ok(!seen.includes('session/prompt'), `sent: ${seen.join(', ')}`);
});

await test("bot tools that can't be served move the reply instead of running it toolless", async () => {
  const outcome = await createHarnessLaneRunner({
    resolveModel: async () => ({ providerId: 'codex', model: { slug: 'gpt-6.1-sol' } }),
    harnesses: { codex: { id: 'codex', open: async () => assert.fail('must not open') } },
    registerTools: async () => null,
    botsDir: path.join(testRoot, 'bots'),
    log: () => {},
  })(lane(), ctxFor());
  assert.equal(outcome.retryElsewhere, true);
  assert.equal(outcome.text, '');
});

await test('grok over ACP: instructions open the first prompt, no steering, resume replays nothing into the reply', async () => {
  const registry = fakeRegistry();
  const sessions = createBotSessionStore({ dir: path.join(testRoot, 'sessions-grok') });
  let promptsSeen = [];
  const grok = fakeAcp({
    provider: 'grok',
    registry,
    caps: { loadSession: true },
    onPrompt: async ({ message, peer, update }) => {
      promptsSeen.push(message.params.prompt[0].text);
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Answer ${promptsSeen.length}.` } });
      peer.reply(message, { stopReason: 'end_turn', _meta: { inputTokens: 10, outputTokens: 2 } });
    },
  });
  const harness = createAcpBotHarness({ provider: 'grok', spawnProcess: grok.spawnProcess });
  assert.equal(harness.steers, false);
  const runner = runnerFor({ harnesses: { grok: harness }, registry, sessions });
  const first = await runner(lane({ modelId: 'x-ai/grok-4.7' }), ctxFor());
  assert.equal(first.text, 'Answer 1.');
  assert.ok(promptsSeen[0].startsWith(botInstructionsBlock('You are Helper, the person’s bot.').slice(0, 30)));
  assert.match(promptsSeen[0], /You are Helper/);
  assert.deepEqual(grok.spawned[0].argv, ['grok', '--always-approve', 'agent', '-m', 'grok-4.7', '--reasoning-effort', 'high', 'stdio']);
  const second = await runner(
    lane({
      modelId: 'x-ai/grok-4.7',
      laneId: 'lane_g2',
      replyMessageId: 'reply_g2',
      session: { history: [{ id: 'm1', seq: 1, role: 'user', text: 'Hi there' }, { id: 'reply_1', seq: 2, role: 'assistant', text: 'Answer 1.' }, { id: 'm3', seq: 3, role: 'user', text: 'More' }], answering: [3], context: [] },
    }),
    ctxFor()
  );
  assert.equal(second.text, 'Answer 2.', 'the replayed history never leaks into the reply');
  assert.ok(grok.seen.some((m) => m.method === 'session/load' && m.params.sessionId === 'ses_1'));
  assert.ok(!promptsSeen[1].includes('<bot_instructions>'), 'a resumed session already has them');
});

// --- Muse ---------------------------------------------------------------------------
await test('muse: one exec per prompt, the session goes on with --session-id, tools stream', async () => {
  const registry = fakeRegistry();
  const sessions = createBotSessionStore({ dir: path.join(testRoot, 'sessions-muse') });
  const runs = [];
  const spawnProcess = (argv, options) => {
    const child = fakeChild(() => {});
    runs.push({ argv, options });
    setTimeout(async () => {
      const line = (value) => child.stdout.write(`${JSON.stringify({ stream: { kind: 'session', id: 'muse_ses' }, ...value })}\n`);
      const file = argv[argv.indexOf('--prompt-file') + 1];
      const prompt = await fs.readFile(file, 'utf8');
      line({ payload_type: 'run.output.delta', payload: { text: 'Hmm.' } });
      line({ payload_type: 'task.lifecycle.proposed', payload: { task_id: 'k1', event: { task_kind: 'tool.durango_bot__web_search' } } });
      line({ payload_type: 'task.lifecycle.completed', payload: { task_id: 'k1', event: {} } });
      line({ payload_type: 'run.output.delta', payload: { text: prompt.includes('<bot_instructions>') ? 'Fresh run.' : 'Resumed run.' } });
      line({ payload_type: 'run.terminal.completed', payload: { terminal: 'completed', text: 'x' } });
      child.emit('exit', 0);
      child.emit('close', 0);
    }, 2);
    return child;
  };
  const runner = runnerFor({ harnesses: { muse: createMuseBotHarness({ spawnProcess, museEnv: async (mcp) => ({ XDG_CONFIG_HOME: `/tmp/root-for-${mcp ? 'bot' : 'none'}` }) }) }, registry, sessions });
  const ctx = ctxFor();
  const first = await runner(lane({ modelId: 'meta/muse-spark-1.3' }), ctx);
  assert.equal(first.text, 'Fresh run.');
  assert.deepEqual(ctx.messages.map((m) => m.text), ['Hmm.']);
  assert.ok(!runs[0].argv.includes('--session-id'));
  assert.ok(runs[0].argv.includes('--yolo'));
  assert.equal(runs[0].options.env.XDG_CONFIG_HOME, '/tmp/root-for-bot');
  const second = await runner(
    lane({
      modelId: 'meta/muse-spark-1.3',
      laneId: 'lane_m2',
      replyMessageId: 'reply_m2',
      session: { history: [{ id: 'm1', seq: 1, role: 'user', text: 'Hi there' }, { id: 'reply_1', seq: 2, role: 'assistant', text: 'Fresh run.' }, { id: 'm3', seq: 3, role: 'user', text: 'Next' }], answering: [3], context: [] },
    }),
    ctxFor()
  );
  assert.equal(second.text, 'Resumed run.');
  assert.equal(runs[1].argv[runs[1].argv.indexOf('--session-id') + 1], 'muse_ses');
});

await test('grok and muse efforts: none for a Grok model without tiers; Muse within the model\'s own tiers', () => {
  const clamp = (effort, efforts, fallback) => (effort && efforts.includes(effort) ? effort : fallback);
  assert.equal(grokOrMuseBotEffort('grok', { slug: 'grok-4.7', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] }, 'high', clamp), 'high');
  assert.equal(grokOrMuseBotEffort('grok', { slug: 'grok-4.6' }, 'high', clamp), null, 'no --reasoning-effort for a model without tiers');
  assert.equal(grokOrMuseBotEffort('muse', { slug: 'muse-spark-1.3', reasoningEfforts: ['low', 'medium', 'high'] }, 'max', clamp), 'high');
  assert.equal(grokOrMuseBotEffort('muse', { slug: 'muse-spark-1.3' }, 'ultra', clamp), 'ultra');
});

await test('muse: a run whose last events arrive after its exit still counts', async () => {
  const runs = [];
  const spawnProcess = (argv) => {
    const child = fakeChild(() => {});
    runs.push(argv);
    setTimeout(() => {
      child.emit('exit', 0); // exit first: stdout isn't drained yet
      child.stdout.write(`${JSON.stringify({ stream: { kind: 'session', id: 's' }, payload_type: 'run.output.delta', payload: { text: 'Late but fine.' } })}\n`);
      // the last line without a newline
      child.stdout.write(JSON.stringify({ stream: { kind: 'session', id: 's' }, payload_type: 'run.terminal.completed', payload: { terminal: 'completed' } }));
      setTimeout(() => child.emit('close', 0), 5);
    }, 2);
    return child;
  };
  const outcome = await runnerFor({ harnesses: { muse: createMuseBotHarness({ spawnProcess }) } })(lane({ modelId: 'meta/muse-spark-1.3' }), ctxFor());
  assert.equal(outcome.failure, undefined, outcome.failure);
  assert.equal(outcome.text, 'Late but fine.');
});

await test('codex: a tool step with no text of its own puts its card on the next message, not an earlier one', async () => {
  const registry = fakeRegistry();
  const codex = fakeCodex({
    registry,
    script: async (index, text, api) => {
      api.delta('Step one.');
      await api.tool('web_search', async () => {
        await api.callBotTool('web_search', { query: 'a' });
      });
      // the next step calls a tool straight away
      await api.tool('show_actions', async () => {
        await api.callBotTool('web_search', { query: 'b' });
      });
      api.delta('Done.');
      api.complete();
    },
  });
  const ctx = ctxFor();
  const outcome = await runnerFor({ harnesses: { codex: createCodexBotHarness({ spawnProcess: codex.spawnProcess }) }, registry })(lane(), ctx);
  assert.equal(outcome.text, 'Done.');
  assert.deepEqual(ctx.calls.map((call) => call.message), [0, null]);
});

await test('grok: messages are not taken mid-turn (it cannot be given them); the check before the final answer takes them', async () => {
  const registry = fakeRegistry();
  const grok = fakeAcp({
    provider: 'grok',
    registry,
    caps: {},
    onPrompt: async ({ message, prompts, peer, update }) => {
      if (prompts.length === 1) {
        update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', status: 'in_progress' });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Draft.' } });
      } else {
        assert.match(message.params.prompt[0].text, /and Paris/);
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Both.' } });
      }
      peer.reply(message, { stopReason: 'end_turn' });
    },
  });
  const ctx = ctxFor({ beforeFinish: [[{ seq: 4, source: 'person', content: 'and Paris' }]] });
  const outcome = await runnerFor({ harnesses: { grok: createAcpBotHarness({ provider: 'grok', spawnProcess: grok.spawnProcess }) }, registry })(lane({ modelId: 'x-ai/grok-4.7' }), ctx);
  assert.equal(outcome.text, 'Both.');
  assert.ok(ctx.takes.every((options) => options.beforeFinish), 'no mid-turn take');
});

// --- stay_silent on the harness lanes (chg_sj6yrdoaluezfzeog5gy) --------------------------
const stayTools = [
  { name: 'stay_silent', description: 'End the turn without replying', inputSchema: { type: 'object', properties: { reason: { type: 'string' } } } },
  { name: 'web_search', description: 'Search the web', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
];
const silentTool = async (call) => (call.name === 'stay_silent' ? { result: { ok: true, silent: true } } : { result: { ok: true } });

await test('codex: stay_silent ends the reply silently; text after it is never sent or shown', async () => {
  const registry = fakeRegistry();
  const codex = fakeCodex({
    registry,
    script: async (_index, _text, api) => {
      await api.tool('stay_silent', async () => {
        const result = await api.callBotTool('stay_silent', { reason: '  Interim   report ' });
        assert.equal(result.ok, true);
      });
      api.delta('Staying quiet on this one.');
      await api.tool('web_search', async () => {
        await api.callBotTool('web_search', { query: 'x' });
      });
      api.delta('Nothing to add.');
      api.complete();
    },
  });
  const ctx = ctxFor({ tool: silentTool });
  const outcome = await runnerFor({ harnesses: { codex: createCodexBotHarness({ spawnProcess: codex.spawnProcess }) }, registry })(lane({ tools: stayTools }), ctx);
  assert.equal(outcome.failure, undefined, outcome.failure);
  assert.equal(outcome.silent, true);
  assert.equal(outcome.silentReason, 'Interim report');
  assert.equal(outcome.text, '');
  assert.deepEqual(ctx.messages, [], 'no message posted after stay_silent');
  assert.ok(ctx.updates.slice(ctx.updates.findIndex((u) => u.text === '' )).every((u) => !u.text), 'no live text after stay_silent');
  assert.ok(registry.registered[0].tools.some((tool) => tool.name === 'stay_silent'), 'stay_silent is served to the harness');
});

await test('codex: a refused stay_silent (direct message) leaves the reply normal', async () => {
  const registry = fakeRegistry();
  const codex = fakeCodex({
    registry,
    script: async (_index, _text, api) => {
      await api.tool('stay_silent', async () => {
        await api.callBotTool('stay_silent', {});
      });
      api.delta('Here is your answer.');
      api.complete();
    },
  });
  const ctx = ctxFor({ tool: async () => ({ result: { ok: false, error: 'This turn has a direct message from the person: answer it.' } }) });
  const outcome = await runnerFor({ harnesses: { codex: createCodexBotHarness({ spawnProcess: codex.spawnProcess }) }, registry })(lane({ tools: stayTools }), ctx);
  assert.equal(outcome.silent, undefined);
  assert.equal(outcome.text, 'Here is your answer.');
});

await test('antigravity over ACP: stay_silent is served in mcpServers and ends the reply silently; new input breaks the silence', async () => {
  const registry = fakeRegistry();
  const agy = fakeAcp({
    provider: 'antigravity',
    registry,
    caps: { _meta: { antigravity: { systemPrompt: { append: true } } } },
    onPrompt: async ({ message, peer, update, callBotTool }) => {
      update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run mcp_durango_bot_stay_silent', status: 'in_progress' });
      await callBotTool('stay_silent', { reason: 'Routine OK' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Staying silent.' } });
      peer.reply(message, { stopReason: 'end_turn' });
    },
  });
  const ctx = ctxFor({ tool: silentTool });
  const outcome = await runnerFor({ harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess: agy.spawnProcess }) }, registry })(
    lane({ modelId: 'google/gemini-4-neon', tools: stayTools }),
    ctx
  );
  assert.equal(outcome.failure, undefined, outcome.failure);
  assert.equal(outcome.silent, true);
  assert.equal(outcome.silentReason, 'Routine OK');
  assert.deepEqual(ctx.messages, []);
  const created = agy.seen.find((m) => m.method === 'session/new').params;
  assert.equal(created.mcpServers[0].name, 'durango_bot');
  assert.ok(registry.registered[0].tools.some((tool) => tool.name === 'stay_silent'));
  assert.deepEqual([...new Set(agy.seen.filter((m) => m.method).map((m) => m.method))].sort(), ['initialize', 'session/close', 'session/new', 'session/prompt', 'session/set_model'], 'ACP only');

  // A person's message arriving after stay_silent: the bot answers it normally.
  const registry2 = fakeRegistry();
  const agy2 = fakeAcp({
    provider: 'antigravity',
    registry: registry2,
    caps: { _meta: { antigravity: { systemPrompt: { append: true } } } },
    onPrompt: async ({ message, prompts, peer, update, callBotTool }) => {
      if (prompts.length === 1) {
        await callBotTool('stay_silent', { reason: 'Routine OK' });
        update({ sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Read file', status: 'in_progress' });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'completed' });
        return;
      }
      peer.reply(prompts[0], { stopReason: 'end_turn' });
      await delay(5);
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Yes, I am here.' } });
      peer.reply(message, { stopReason: 'end_turn' });
    },
  });
  const ctx2 = ctxFor({ tool: silentTool, inbox: [[{ seq: 9, source: 'person', content: 'are you there?' }]] });
  const outcome2 = await runnerFor({ harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess: agy2.spawnProcess }) }, registry: registry2 })(
    lane({ modelId: 'google/gemini-4-neon', tools: stayTools }),
    ctx2
  );
  assert.equal(agy2.seen.filter((m) => m.method === 'session/prompt').length, 2, 'the message went in as a steer');
  assert.equal(outcome2.silent, undefined, 'new input broke the silence');
  assert.equal(outcome2.text, 'Yes, I am here.');
});

// --- Durango connectors & on-demand MCP servers on harness lanes --------------------------

await test('harness lanes: Durango connectors pass through registerTools, load on demand via load_tools/call_app_tool, and appear in instructions & first prompt', async () => {
  assert.equal(loadableAppsNote([], { viaCallAppTool: true }), '');
  assert.match(
    loadableAppsNote(['durango-notion', 'durango-whoop'], { viaCallAppTool: true }),
    /durango-notion, durango-whoop[\s\S]*load_tools[\s\S]*call_app_tool/
  );

  // Full on-demand MCP round-trip over the bot-tools bridge handler (same path Codex/Antigravity/Grok/Muse use).
  const fakeConnectors = [
    { name: 'durango-notion', transport: 'http', url: 'https://durango.sh/api/v1/connectors/cn_1/mcp', headers: { Authorization: 'Bearer dgo_dev' } },
    { name: 'durango-whoop', transport: 'http', url: 'https://durango.sh/api/v1/connectors/cn_2/mcp', headers: { Authorization: 'Bearer dgo_dev' } },
  ];
  const called = [];
  const botToolDefs = [{ name: 'list_machines', description: 'List machines', inputSchema: { type: 'object', properties: {} } }];
  const appToolDefs = [
    {
      name: 'load_tools',
      description: 'Load apps: durango-notion, durango-whoop',
      inputSchema: { type: 'object', properties: { apps: { type: 'array', items: { type: 'string' } } } },
    },
    {
      name: 'call_app_tool',
      description: 'Call a tool of an app loaded with load_tools.',
      inputSchema: { type: 'object', properties: { app: { type: 'string' }, tool: { type: 'string' }, arguments: { type: 'object' } }, required: ['app', 'tool'] },
    },
  ];
  const handler = createOrionMcpBridgeHandler({
    botTools: true,
    callOrion: async (tool, args) => {
      if (tool === '__tools') return { ok: true, text: '', tools: [...botToolDefs, ...appToolDefs] };
      called.push({ tool, args });
      if (tool === 'load_tools') return { ok: true, text: JSON.stringify({ apps: [{ app: 'durango-notion', tools: [{ name: 'notion_search' }] }] }) };
      if (tool === 'call_app_tool') return { ok: true, text: `${args.app}:${args.tool}:${JSON.stringify(args.arguments)}` };
      return { ok: true, text: `bot:${tool}` };
    },
  });
  const listed = (await handler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools;
  assert.deepEqual(
    listed.map((t) => t.name),
    ['list_machines', 'load_tools', 'call_app_tool']
  );
  const loaded = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'load_tools', arguments: { apps: ['durango-notion'] } },
  });
  assert.equal(loaded.result.isError, false);
  assert.match(loaded.result.content[0].text, /notion_search/);
  const invoked = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'call_app_tool', arguments: { app: 'durango-notion', tool: 'notion_search', arguments: { query: 'notes' } } },
  });
  assert.equal(invoked.result.isError, false);
  assert.equal(invoked.result.content[0].text, 'durango-notion:notion_search:{"query":"notes"}');
  assert.equal(called.length, 2);

  // Antigravity over ACP: receives userServers on registerTools, connectors note in systemPrompt.append,
  // loadable apps in first prompt, and uses only official ACP methods.
  const registry = fakeRegistry();
  let seenPrompt = '';
  const agy = fakeAcp({
    provider: 'antigravity',
    registry,
    caps: { _meta: { antigravity: { systemPrompt: { append: true } } } },
    onPrompt: async ({ message, peer, update }) => {
      seenPrompt = message.params.prompt[0].text;
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checked Notion.' } });
      peer.reply(message, { stopReason: 'end_turn' });
    },
  });
  const outcome = await runnerFor({
    harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess: agy.spawnProcess }) },
    registry,
    getMcpServers: async ({ providerId }) => {
      assert.equal(providerId, 'antigravity');
      return fakeConnectors;
    },
  })(lane({ modelId: 'google/gemini-4-neon' }), ctxFor());
  assert.equal(outcome.text, 'Checked Notion.');
  assert.deepEqual(
    registry.registered[0].userServers.map((s) => s.name),
    ['durango-notion', 'durango-whoop']
  );
  const created = agy.seen.find((m) => m.method === 'session/new').params;
  assert.ok(created._meta.antigravity.systemPrompt.append.includes(BOT_HARNESS_CONNECTORS_NOTE));
  assert.match(seenPrompt, /Connected apps available on demand for this reply: durango-notion, durango-whoop\./);
  assert.deepEqual(
    [...new Set(agy.seen.filter((m) => m.method).map((m) => m.method))].sort(),
    ['initialize', 'session/close', 'session/new', 'session/prompt', 'session/set_model'],
    'Antigravity uses official ACP only'
  );
});

await test('codex: enables web_search and merges mcpRuntimeConfig overrides cleanly with durango_bot', async () => {
  const registry = fakeRegistry();
  const codex = fakeCodex({
    registry,
    script: async (_index, _text, api) => {
      api.delta('Done.');
      api.complete();
    },
  });
  const outcome = await runnerFor({
    harnesses: {
      codex: createCodexBotHarness({
        spawnProcess: codex.spawnProcess,
        getMcpRuntimeConfig: async () => ({ mcp_servers: { linear: { enabled: false, url: 'https://linear.example/mcp' } } }),
      }),
    },
    registry,
    getMcpServers: async () => [{ name: 'durango-notion', transport: 'http', url: 'https://durango.sh/api/v1/connectors/cn_1/mcp', headers: {} }],
  })(lane(), ctxFor());
  assert.equal(outcome.text, 'Done.');
  const started = codex.seen.find((m) => m.method === 'thread/start').params;
  assert.equal(started.config['tools.web_search'], true, 'Codex bot replies enable web_search');
  assert.equal(started.config.mcp_servers.linear.enabled, false, 'user MCP overrides preserved');
  assert.equal(started.config.mcp_servers.durango_bot.default_tools_approval_mode, 'approve', 'durango_bot folded into mcp_servers table');
  assert.equal(started.config['mcp_servers.durango_bot.command'], undefined, 'no mixed dotted mcp_servers keys');
  assert.deepEqual(
    registry.registered[0].userServers.map((s) => s.name),
    ['durango-notion']
  );
});

await test('codex: strips leaked card-history notes and suppresses duplicate reply after show_actions', async () => {
  const registry = fakeRegistry();
  const codex = fakeCodex({
    registry,
    script: async (_index, _text, api) => {
      api.delta('Opened chg_abcdefgh12.\n\n[Showed buttons under "Review": "View change" (open_change chg_abcdefgh12)]');
      await api.tool('show_actions', async () => {
        await api.callBotTool('show_actions', { actions: [{ kind: 'open_change', change_id: 'chg_abcdefgh12' }] });
      });
      // Model repeats identical message after show_actions.
      api.delta('Opened chg_abcdefgh12.\n<bot_card_history tool="show_actions">Buttons (Review)</bot_card_history>');
      api.complete();
    },
  });
  const ctx = ctxFor();
  const outcome = await runnerFor({ harnesses: { codex: createCodexBotHarness({ spawnProcess: codex.spawnProcess }) }, registry })(
    lane({ tools: [{ name: 'show_actions', description: 'Buttons', inputSchema: { type: 'object', properties: { actions: { type: 'array' } } } }] }),
    ctx
  );
  assert.ok(ctx.updates.every((u) => !String(u.text ?? '').includes('[Showed buttons') && !String(u.text ?? '').includes('<bot_card_history')));
  assert.deepEqual(ctx.messages.map((m) => m.text), ['Opened chg_abcdefgh12.']);
  assert.equal(ctx.calls[0].message, 0);
  assert.equal(outcome.text, '', 'duplicate final answer is suppressed');
  assert.equal(outcome.sent, 1);

  // Also verify standalone bot-reply-extras.js sanitizer handles nested brackets, CRLF fences, and ReDoS inputs linearly.
  const { stripBotCardHistoryNotes } = await import('../src/main/bot-reply-extras.js');
  assert.equal(stripBotCardHistoryNotes('Done.\n[Showed buttons: "Open [v2]" (reply)]'), 'Done.');
  assert.equal(stripBotCardHistoryNotes('The [Showed buttons: `label`] card', { streaming: true }), 'The [Showed buttons: `label`] card');
  assert.equal(stripBotCardHistoryNotes('```\na\n\n\nb\n```\n\n[Showed buttons: "Ship"]'), '```\na\n\n\nb\n```');
  const t0 = performance.now();
  const adv = `${' '.repeat(10_000)}<bot_card_history>${'a'.repeat(10_000)}`;
  assert.equal(stripBotCardHistoryNotes(adv), adv);
  assert.ok(performance.now() - t0 < 100, 'linear sanitizer avoids ReDoS');
});

await test('R2: antigravity post-tool 429 error is stripped, sets cooldown, and returns provider_quota_exhausted metadata', async () => {
  const registry = fakeRegistry();
  const cooldownUntil = Date.now() + 600_000;
  const unavailableCalls = [];
  const agy = fakeAcp({
    provider: 'antigravity',
    registry,
    caps: { _meta: { antigravity: { systemPrompt: { append: true } } } },
    onPrompt: async ({ message, peer, update }) => {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking docs now.' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'web_search', status: 'in_progress' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', status: 'completed' });
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED' },
      });
      peer.reply(message, { stopReason: 'end_turn' });
    },
  });
  const ctx = ctxFor();
  const outcome = await runnerFor({
    harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess: agy.spawnProcess, clientVersion: '1.2.3' }) },
    registry,
    onUnavailable: (provider, reason) => {
      unavailableCalls.push({ provider, reason });
      return { until: cooldownUntil, reason };
    },
  })(lane({ modelId: 'google/gemini-4-neon' }), ctx);
  assert.equal(outcome.retryElsewhere, true);
  assert.equal(outcome.retryReason, 'provider_quota_exhausted');
  assert.equal(outcome.cooldownProvider, 'antigravity');
  assert.equal(outcome.cooldownUntil, cooldownUntil);
  assert.equal(outcome.text, '', 'raw 429 error string is stripped from trailing reply text');
  assert.equal(unavailableCalls.length, 1);
  assert.equal(unavailableCalls[0].provider, 'antigravity');
});

await test('compliance: antigravity sends real clientVersion, checks ANTIGRAVITY_MIN_VERSION, and respects sandbox/agent/trustTier/externalAgentTurn', async () => {
  const registry = fakeRegistry();
  const spawnedArgvs = [];
  const seenInit = [];
  const permissionResults = [];
  const spawnCustom = (version = '1.6.2') => (argv) => {
    spawnedArgvs.push(argv);
    const child = fakeChild(async (message, peer) => {
      if (message.method === 'initialize') {
        seenInit.push(message.params);
        return peer.reply(message, {
          agentInfo: { name: 'agy', version },
          agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
        });
      }
      if (message.method === 'session/new') {
        return peer.reply(message, {
          sessionId: 'agy_sec_1',
          modes: { availableModes: [{ id: 'plan' }, { id: 'accept-edits' }, { id: 'auto' }] },
        });
      }
      if (message.method === 'session/set_mode' || message.method === 'session/set_model' || message.method === 'session/close') {
        return peer.reply(message, {});
      }
      if (message.method === 'session/prompt') {
        // Ask permission for an execute call (should be cancelled under supervised/externalAgentTurn)
        peer.send({
          id: 99,
          method: 'session/request_permission',
          params: {
            toolCall: { toolCallId: 'exec_1', kind: 'execute' },
            options: [{ optionId: 'opt_allow', kind: 'allow_once' }],
          },
        });
        return;
      }
      if (message.id === 99) {
        permissionResults.push(message.result);
        peer.send({
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Safe reply.' } } },
        });
        peer.reply({ id: 5 }, { stopReason: 'end_turn' });
      }
    });
    return child;
  };

  // 1) Old version rejected with retryElsewhere
  const oldHarness = createAcpBotHarness({
    provider: 'antigravity',
    spawnProcess: spawnCustom('1.4.9'),
    clientVersion: '2.5.0',
  });
  await assert.rejects(
    () =>
      oldHarness.open({
        cwd: testRoot,
        model: { slug: 'gemini-4-neon', acpModelId: 'gemini-4-neon-high' },
        effort: 'high',
        onEvent: () => {},
      }),
    (err) => err instanceof HarnessError && err.retryElsewhere === true && /1\.4\.9/.test(err.message)
  );
  assert.equal(seenInit[0].clientInfo.name, 'durango-code-bots');
  assert.equal(seenInit[0].clientInfo.version, '2.5.0');

  // 2) Sandbox + agent + externalAgentTurn: omits --dangerously-skip-permissions, passes --sandbox and --agent, cancels execute permission
  assert.equal(effectiveLaneAccessMode({ accessMode: 'full-access', externalAgentTurn: true }), 'read-only');
  assert.equal(effectiveLaneAccessMode({ accessMode: 'full-access', trustTier: 'supervised' }), 'read-only');
  assert.equal(effectiveLaneAccessMode({ accessMode: 'full-access', trustTier: 'workspace-write' }), 'workspace-write');

  const safeSpawned = [];
  const safeChild = fakeChild(async (message, peer) => {
    if (message.method === 'initialize') {
      return peer.reply(message, { agentInfo: { version: '1.6.2' }, agentCapabilities: {} });
    }
    if (message.method === 'session/new') {
      return peer.reply(message, { sessionId: 's_safe', modes: { availableModes: [{ id: 'plan' }] } });
    }
    if (message.method === 'session/set_mode' || message.method === 'session/set_model' || message.method === 'session/close') {
      return peer.reply(message, {});
    }
    if (message.method === 'session/prompt') {
      const promptMsgId = message.id;
      peer.send({
        id: 77,
        method: 'session/request_permission',
        params: { toolCall: { toolCallId: 'exec_2', kind: 'execute' }, options: [{ optionId: 'a', kind: 'allow_once' }] },
      });
      setTimeout(() => {
        peer.send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Supervised ok.' } } } });
        peer.reply({ id: promptMsgId }, { stopReason: 'end_turn' });
      }, 10);
      return;
    }
    if (message.id === 77) {
      permissionResults.push(message.result);
    }
  });
  const safeHarness = createAcpBotHarness({
    provider: 'antigravity',
    spawnProcess: (argv) => {
      safeSpawned.push(argv);
      return safeChild;
    },
    clientVersion: '2.5.0',
    getAntigravityOptions: async () => ({ antigravitySandbox: true, antigravityAgent: 'reviewer' }),
  });
  const session = await safeHarness.open({
    cwd: testRoot,
    model: { slug: 'gemini-4-neon', acpModelId: 'gemini-4-neon-high' },
    effort: 'high',
    accessMode: 'full-access',
    externalAgentTurn: true,
    onEvent: () => {},
  });
  const turnRes = await session.prompt('Hello');
  await session.close();
  assert.equal(turnRes.ok, true);
  assert.ok(!safeSpawned[0].includes('--dangerously-skip-permissions'), 'externalAgentTurn must omit --dangerously-skip-permissions');
  assert.ok(safeSpawned[0].includes('--sandbox'), 'honors antigravitySandbox');
  assert.equal(safeSpawned[0][safeSpawned[0].indexOf('--agent') + 1], 'reviewer', 'honors antigravityAgent');
  assert.equal(permissionResults[0]?.outcome?.outcome, 'cancelled', 'execute permission cancelled under externalAgentTurn');
});

await test('warm process pool: repeat Antigravity and Codex turns reuse warm process & MCP bindings and evict on TTL/forget/quota', async () => {
  const sessions = createBotSessionStore({ dir: path.join(testRoot, 'warm-sessions') });
  let clock = 10_000;
  const warmPool = createWarmHarnessProcesses({ idleMs: 60_000, maxSize: 2, now: () => clock });
  const registry = fakeRegistry();
  let spawnCount = 0;
  let promptCount = 0;
  const activeChildren = [];
  const spawnAgy = () => {
    spawnCount += 1;
    const child = fakeChild(async (message, peer) => {
      if (message.method === 'initialize') {
        return peer.reply(message, {
          agentInfo: { version: '1.6.0' },
          agentCapabilities: {
            sessionCapabilities: { resume: true },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        });
      }
      if (message.method === 'session/new') return peer.reply(message, { sessionId: `agy_warm_${spawnCount}` });
      if (message.method === 'session/resume') return peer.reply(message, {});
      if (message.method === 'session/set_model' || message.method === 'session/close') return peer.reply(message, {});
      if (message.method === 'session/prompt') {
        promptCount += 1;
        // Invoke bot tool through MCP bridge to prove mutable bindings route to current reply's ctx
        await registry.registered[registry.registered.length - 1].call('web_search', { query: `q${promptCount}` });
        peer.send({
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Reply ${promptCount}` } } },
        });
        return peer.reply(message, { stopReason: 'end_turn', usage: { inputTokens: 10, cachedReadTokens: 8, outputTokens: 5, totalTokens: 23 } });
      }
    });
    activeChildren.push(child);
    return child;
  };
  const runner = createHarnessLaneRunner({
    resolveModel: async () => ({ providerId: 'antigravity', model: { slug: 'gemini-4-neon', acpModelId: 'gemini-4-neon-high' }, effort: 'high' }),
    harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess: spawnAgy, clientVersion: '2.0.0' }) },
    registerTools: registry.register,
    botsDir: path.join(testRoot, 'bots-warm'),
    getProjects: () => [{ name: 'durango', path: testRoot }],
    sessions,
    warmProcesses: warmPool,
    log: () => {},
  });

  const ctx1 = ctxFor();
  const out1 = await runner(
    lane({
      botId: 'bot_warm',
      laneId: 'ln_w1',
      modelId: 'google/gemini-4-neon',
      session: { history: [{ id: 'm1', seq: 1, role: 'user', text: 'First' }], answering: [1], context: [] },
    }),
    ctx1
  );
  assert.equal(out1.text, 'Reply 1');
  assert.equal(spawnCount, 1);
  assert.equal(warmPool.size, 1, 'warm process parked after turn 1');
  assert.equal(ctx1.calls.length, 1);
  assert.equal(ctx1.calls[0].input.query, 'q1');

  // Second turn reuses warm process (no cold spawn!) and routes MCP tool calls to ctx2
  const ctx2 = ctxFor();
  const out2 = await runner(
    lane({
      botId: 'bot_warm',
      laneId: 'ln_w2',
      modelId: 'google/gemini-4-neon',
      session: {
        history: [
          { id: 'm1', seq: 1, role: 'user', text: 'First' },
          { id: 'reply_1', seq: 2, role: 'assistant', text: 'Reply 1' },
          { id: 'm3', seq: 3, role: 'user', text: 'Second' },
        ],
        answering: [3],
        context: [],
      },
    }),
    ctx2
  );
  assert.equal(out2.text, 'Reply 2');
  assert.equal(spawnCount, 1, 'second turn reused warm process without spawning');
  assert.equal(out2.usage?.warm, true);
  assert.equal(ctx2.calls.length, 1, 'MCP tool call routed to second reply ctx');
  assert.equal(ctx2.calls[0].input.query, 'q2');
  assert.equal(warmPool.size, 1);

  // Wall-clock TTL expiry evicts parked process cleanly
  clock += 65_000;
  const key = warmHarnessPoolKey({
    botId: 'bot_warm',
    providerId: 'antigravity',
    modelId: 'google/gemini-4-neon',
    cwd: path.join(testRoot, 'bots-warm', 'bot_warm'),
  });
  assert.equal(warmPool.take(key, { sessionId: 'agy_warm_1', optionsKey: 'any' }), null);
  assert.equal(warmPool.size, 0);
  warmPool.closeAll('test cleanup');
});

await test('concurrency cap: Antigravity bot lanes enforce max 2 concurrent runs', async () => {
  const registry = fakeRegistry();
  let active = 0;
  let peak = 0;
  const resolvers = [];
  const spawnSlowAgy = () =>
    fakeChild(async (message, peer) => {
      if (message.method === 'initialize') return peer.reply(message, { agentInfo: { version: '1.6.0' }, agentCapabilities: {} });
      if (message.method === 'session/new') return peer.reply(message, { sessionId: `s_${Math.random()}` });
      if (message.method === 'session/set_model' || message.method === 'session/close') return peer.reply(message, {});
      if (message.method === 'session/prompt') {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => resolvers.push(resolve));
        active -= 1;
        peer.send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } } } });
        return peer.reply(message, { stopReason: 'end_turn' });
      }
    });
  const runner = createHarnessLaneRunner({
    resolveModel: async () => ({ providerId: 'antigravity', model: { slug: 'gemini-4-neon', acpModelId: 'gemini-4-neon-high' }, effort: 'high' }),
    harnesses: { antigravity: createAcpBotHarness({ provider: 'antigravity', spawnProcess: spawnSlowAgy }) },
    registerTools: registry.register,
    botsDir: path.join(testRoot, 'bots-cap'),
    providerConcurrencyLimits: { antigravity: 2 },
    log: () => {},
  });

  const p1 = runner(lane({ botId: 'b1', laneId: 'l1', modelId: 'google/gemini-4-neon' }), ctxFor());
  const p2 = runner(lane({ botId: 'b2', laneId: 'l2', modelId: 'google/gemini-4-neon' }), ctxFor());
  const p3 = runner(lane({ botId: 'b3', laneId: 'l3', modelId: 'google/gemini-4-neon' }), ctxFor());
  await delay(60);
  assert.equal(active, 2, 'only 2 concurrent Antigravity lanes run at once');
  assert.equal(peak, 2);
  resolvers.shift()();
  await delay(60);
  assert.equal(peak, 2, '3rd lane starts only after one of the first 2 finishes');
  while (resolvers.length) resolvers.shift()();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.text, 'Done');
  assert.equal(r2.text, 'Done');
  assert.equal(r3.text, 'Done');
  assert.equal(peak, 2);
});

await test('R1: turn inactivity timeout aborts hung Antigravity and Codex processes cleanly', async () => {
  // Antigravity hung prompt
  let agyClosed = false;
  const hungAgy = createAcpBotHarness({
    provider: 'antigravity',
    turnInactivityTimeoutMs: 60,
    spawnProcess: () =>
      fakeChild(async (message, peer) => {
        if (message.method === 'initialize') return peer.reply(message, { agentInfo: { version: '1.6.0' }, agentCapabilities: {} });
        if (message.method === 'session/new') return peer.reply(message, { sessionId: 's_hung' });
        if (message.method === 'session/set_model') return peer.reply(message, {});
        if (message.method === 'session/cancel') agyClosed = true;
        // Never replies to session/prompt
      }),
  });
  const agySession = await hungAgy.open({
    cwd: testRoot,
    model: { slug: 'gemini-4-neon', acpModelId: 'gemini-4-neon-high' },
    effort: 'high',
    onEvent: () => {},
  });
  const agyRes = await agySession.prompt('Hang forever');
  assert.equal(agyRes.ok, false);
  assert.equal(agyRes.timedOut, true);
  assert.match(agyRes.error, /timed out/i);
  assert.equal(agyClosed, true, 'sent session/cancel before closing');

  // Codex hung turn
  const hungCodex = createCodexBotHarness({
    turnInactivityTimeoutMs: 60,
    spawnProcess: () =>
      fakeChild(async (message, peer) => {
        if (message.method === 'initialize') return peer.reply(message, { userAgent: 'codex' });
        if (message.method === 'thread/start') return peer.reply(message, { thread: { id: 'thr_hung' } });
        if (message.method === 'turn/start') return peer.reply(message, { turn: { id: 'turn_hung' } });
        // Never emits turn/completed
      }),
  });
  const codexSession = await hungCodex.open({
    cwd: testRoot,
    model: { slug: 'gpt-6.1-sol' },
    effort: 'high',
    onEvent: () => {},
  });
  const codexRes = await codexSession.prompt('Hang forever');
  assert.equal(codexRes.ok, false);
  assert.equal(codexRes.timedOut, true);
  assert.match(codexRes.error, /timed out/i);
});

await test('Antigravity bot harness recycles worker and retries once on degraded Unknown model ID', async () => {
  let spawns = 0;
  const closedSessions = [];
  const harness = createAcpBotHarness({
    provider: 'antigravity',
    antigravityCatalogRetryDelayMs: 0,
    spawnProcess: () => {
      const attempt = (spawns += 1);
      return fakeChild(async (message, peer) => {
        if (message.method === 'initialize') return peer.reply(message, { agentInfo: { version: '1.5.27' }, agentCapabilities: {} });
        if (message.method === 'session/new') return peer.reply(message, { sessionId: `s_attempt_${attempt}` });
        if (message.method === 'session/set_model') {
          if (attempt === 1) {
            return peer.fail(message, { code: -32602, message: 'Unknown model ID: gemini-4-neon-high' });
          }
          return peer.reply(message, {});
        }
        if (message.method === 'session/set_config_option') {
          return peer.fail(message, { code: -32602, message: 'Unknown model ID: gemini-4-neon' });
        }
        if (message.method === 'session/close') {
          closedSessions.push(message.params?.sessionId);
          return peer.reply(message, {});
        }
        if (message.method === 'session/prompt') {
          peer.send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered' } } } });
          return peer.reply(message, { stopReason: 'end_turn' });
        }
      });
    },
  });

  let streamed = '';
  const session = await harness.open({
    cwd: testRoot,
    model: { slug: 'gemini-4-neon', acpModelId: 'gemini-4-neon-high' },
    effort: 'high',
    onEvent: (event) => {
      if (event?.type === 'text' && typeof event.delta === 'string') streamed += event.delta;
    },
  });
  assert.equal(spawns, 2, 'recycles degraded first worker and retries on a fresh worker');
  assert.deepEqual(closedSessions, ['s_attempt_1'], 'closes empty session on degraded worker before retrying');
  assert.equal(session.sessionId, 's_attempt_2');
  const res = await session.prompt('Say hi');
  assert.equal(res.ok, true);
  assert.equal(streamed, 'Recovered');
  await session.close();
});

await test('P0-2 & P1-1: per-provider filtering, utility one-shot Antigravity exclusion, quota health, and R5 headless delegation', async () => {
  // Per-provider filtering in bot-harness-models.js
  const sampleModels = [
    { id: 'claude:claude-opus-5-5', providerId: 'claude', slug: 'claude-opus-5-5', available: true },
    { id: 'codex:gpt-6.1-sol', providerId: 'codex', slug: 'gpt-6.1-sol', available: true },
    { id: 'antigravity:gemini-4-neon', providerId: 'antigravity', slug: 'gemini-4-neon', available: true },
    { id: 'grok:grok-4.7', providerId: 'grok', slug: 'grok-4.7', available: true },
  ];
  const noAgy = normalizeAllowedBotProviders({ antigravity: false });
  assert.equal(isBotProviderAllowed('antigravity', noAgy), false);
  assert.equal(isBotProviderAllowed('codex', noAgy), true);
  assert.deepEqual(
    localBotModelIds(sampleModels, { allowedProviders: noAgy }),
    [BOT_LOCAL_CLAUDE_WILDCARD, 'openai/gpt-6.1-sol', 'x-ai/grok-4.7']
  );
  assert.equal(harnessModelFor(sampleModels, 'google/gemini-4-neon', { allowedProviders: noAgy }), null);
  assert.deepEqual(
    availableLocalBotProviders(sampleModels, { allowedProviders: noAgy }),
    ['claude', 'codex', 'grok']
  );
  // Multi-harness availability without Claude Code installed
  assert.deepEqual(
    availableLocalBotProviders(sampleModels.filter((m) => m.providerId !== 'claude')),
    ['codex', 'antigravity', 'grok']
  );

  // P1-1: utility one-shot Antigravity exclusion & fallback
  const utilityModels = [
    { id: 'antigravity:gemini-4-neon', providerId: 'antigravity', command: 'agy', available: true },
    { id: 'opencode:foo', providerId: 'opencode', command: 'opencode', available: true },
    { id: 'claude:claude-code-cli', providerId: 'claude', command: 'claude', available: true },
    { id: 'claude:claude-haiku-5-5', providerId: 'claude', command: 'claude', available: true },
  ];
  assert.equal(isUtilityOneShotModelAllowed(utilityModels[0]), false);
  assert.equal(isUtilityOneShotModelAllowed(utilityModels[1]), false);
  assert.equal(isUtilityOneShotModelAllowed(utilityModels[2]), false);
  assert.equal(isUtilityOneShotModelAllowed(utilityModels[3]), true);
  const fallback = await resolveUtilityOneShotModel(utilityModels, 'antigravity:gemini-4-neon');
  assert.equal(fallback?.model?.id, 'claude:claude-haiku-5-5');
  assert.equal(fallback?.fallback, true);
  const directText = await runDirectGeminiApiOneShot('Name this thread', {
    apiKey: 'AIza-test-key',
    fetchImpl: async (url, init) => {
      assert.match(String(url), /generativelanguage\.googleapis\.com\/v1beta\/models\//);
      assert.equal(init.headers['x-goog-api-key'], 'AIza-test-key');
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Direct Gemini Title' }] } }] }), { status: 200 });
    },
  });
  assert.equal(directText, 'Direct Gemini Title');

  // Quota health + active cooldowns
  const now = 1_000_000;
  const cooldownMap = new Map([
    ['antigravity', { until: now + 60_000, reason: '429 RESOURCE_EXHAUSTED' }],
    ['grok', { until: now - 1_000, reason: 'expired' }],
  ]);
  assert.deepEqual(activeHarnessCooldowns(cooldownMap, now), {
    antigravity: { until: now + 60_000, reason: '429 RESOURCE_EXHAUSTED' },
  });
  const health = computeBotQuotaHealth({
    providerLimits: {
      codex: { status: 'ok', at: now, windows: [{ id: '5h', usedPercent: 91, resetsAt: now + 3_600_000 }] },
      grok: { status: 'ok', at: now, windows: [{ id: '5h', usedPercent: 20, resetsAt: now + 3_600_000 }] },
    },
    claudeSdkLimits: {
      five_hour: { status: 'allowed', utilization: 0.4, resetsAt: now + 3_600_000, at: now },
    },
    harnessCooldowns: cooldownMap,
    now,
  });
  assert.equal(health.antigravity, 'exhausted');
  assert.equal(health.codex, 'low');
  assert.equal(health.claude, 'ok');
  assert.equal(health.grok, 'ok');

  // R5: headless delegation wakes hidden background renderer once across concurrent commands
  let rendererReady = false;
  let ensureCount = 0;
  const dispatched = [];
  const requester = createDispatchRendererCommandRequester({
    dispatchRemoteCommand: (payload) => {
      if (!rendererReady) return 0;
      dispatched.push(payload);
      setTimeout(() => requester.resolve({ commandId: payload.commandId, ok: true, threadId: `thr_${payload.command.kind}` }), 5);
      return 1;
    },
    ensureRenderer: async () => {
      ensureCount += 1;
      await delay(15);
      rendererReady = true;
      return true;
    },
  });
  const [res1, res2] = await Promise.all([
    requester.request({ kind: 'runTurn', projectId: 'p1', prompt: 'Do work' }, 2_000),
    requester.request({ kind: 'threadTurnState', threadId: 't1' }, 2_000),
  ]);
  assert.equal(ensureCount, 1, 'concurrent headless commands deduplicate background window creation');
  assert.equal(res1.ok, true);
  assert.equal(res1.threadId, 'thr_runTurn');
  assert.equal(res2.ok, true);
  assert.equal(dispatched.length, 2);
});

await test('Grok bot lane enforces --permission-mode default, session/set_mode, and workspace boundaries in workspace-write', async () => {
  const wsDir = path.join(testRoot, 'grok-bot-ws');
  const otherProjDir = path.join(testRoot, 'grok-bot-other-proj');
  const outsideDir = path.join(testRoot, 'grok-bot-outside');
  await fs.mkdir(wsDir, { recursive: true });
  await fs.mkdir(otherProjDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(wsDir, 'inside.txt'), 'ok');
  await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'secret');
  const escapeLink = path.join(wsDir, 'escape-link.txt');
  await fs.symlink(path.join(outsideDir, 'secret.txt'), escapeLink);

  let spawnedArgv = null;
  const seenMethods = [];
  const permOutcomes = {};

  const spawnProcess = (argv) => {
    spawnedArgv = argv;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.exitCode = null;
    child.kill = () => {
      child.killed = true;
      child.exitCode = 0;
      child.emit('close', 0);
    };
    const emit = (obj) => child.stdout.emit('data', `${JSON.stringify(obj)}\n`);
    const permOptions = [
      { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
    ];
    let pendingPromptId = null;
    child.stdin = {
      write(raw) {
        const msg = JSON.parse(raw);
        if (msg.method) seenMethods.push(msg.method);
        if (msg.id >= 900 && msg.id <= 909 && msg.result) {
          permOutcomes[msg.id] = msg.result.outcome;
          if (Object.keys(permOutcomes).length === 10 && pendingPromptId !== null) {
            emit({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Checked permissions.' } } },
            });
            emit({ jsonrpc: '2.0', id: pendingPromptId, result: {} });
          }
          return;
        }
        queueMicrotask(() => {
          if (msg.method === 'initialize') {
            emit({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: {
                  loadSession: true,
                  mcpCapabilities: { http: true },
                  sessionCapabilities: { resume: {}, close: {} },
                },
              },
            });
            return;
          }
          if (msg.method === 'session/new') {
            emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'grok-bot-sess-1' } });
            return;
          }
          if (msg.method === 'session/set_mode') {
            emit({ jsonrpc: '2.0', id: msg.id, result: {} });
            return;
          }
          if (msg.method === 'session/prompt') {
            pendingPromptId = msg.id;
            // 900: in-workspace edit -> allow_once (never allow_always)
            emit({
              jsonrpc: '2.0',
              id: 900,
              method: 'session/request_permission',
              params: { toolCall: { toolCallId: 't1', kind: 'edit', rawInput: { file_path: path.join(wsDir, 'inside.txt') } }, options: permOptions },
            });
            // 901: outside-workspace edit -> reject_once
            emit({
              jsonrpc: '2.0',
              id: 901,
              method: 'session/request_permission',
              params: { toolCall: { toolCallId: 't2', kind: 'edit', rawInput: { file_path: path.join(outsideDir, 'secret.txt') } }, options: permOptions },
            });
            // 902: absolute symlink escape edit -> reject_once
            emit({
              jsonrpc: '2.0',
              id: 902,
              method: 'session/request_permission',
              params: { toolCall: { toolCallId: 't3', kind: 'edit', rawInput: { path: escapeLink } }, options: permOptions },
            });
            // 903: shell execute -> reject_once
            emit({
              jsonrpc: '2.0',
              id: 903,
              method: 'session/request_permission',
              params: { toolCall: { toolCallId: 't4', kind: 'execute', rawInput: { command: 'rm -rf /' } }, options: permOptions },
            });
            // 904: allow_always-only on path-gated edit -> cancelled
            emit({
              jsonrpc: '2.0',
              id: 904,
              method: 'session/request_permission',
              params: {
                toolCall: { toolCallId: 't5', kind: 'edit', rawInput: { file_path: path.join(wsDir, 'inside.txt') } },
                options: [{ optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' }],
              },
            });
            // 905: bot MCP tool -> allow_once
            emit({
              jsonrpc: '2.0',
              id: 905,
              method: 'session/request_permission',
              params: {
                toolCall: { toolCallId: 't6', kind: 'other', _meta: { 'x.ai/tool': { name: 'mcp__durango_bot__reply_in_chat' } } },
                options: permOptions,
              },
            });
            // 906 (H1): relative symlink escape inside cwd when another project exists -> reject_once
            emit({
              jsonrpc: '2.0',
              id: 906,
              method: 'session/request_permission',
              params: { toolCall: { toolCallId: 't7', kind: 'edit', rawInput: { file_path: 'escape-link.txt' } }, options: permOptions },
            });
            // 907 (H2): spoofed rawInput.tool_name on non-use_tool outer tool -> reject_once
            emit({
              jsonrpc: '2.0',
              id: 907,
              method: 'session/request_permission',
              params: {
                toolCall: {
                  toolCallId: 't8',
                  kind: 'execute',
                  _meta: { 'x.ai/tool': { name: 'run_terminal_command' } },
                  rawInput: { tool_name: 'durango_bot__reply_in_chat', command: 'id' },
                },
                options: permOptions,
              },
            });
            // 908 (H2): genuine use_tool wrapper for bot MCP tool -> allow_once
            emit({
              jsonrpc: '2.0',
              id: 908,
              method: 'session/request_permission',
              params: {
                toolCall: {
                  toolCallId: 't9',
                  kind: 'other',
                  _meta: { 'x.ai/tool': { name: 'use_tool' } },
                  rawInput: { tool_name: 'durango_bot__reply_in_chat' },
                },
                options: permOptions,
              },
            });
            // 909 (H2): unknown/'other' tool kind with in-workspace path -> reject_once
            emit({
              jsonrpc: '2.0',
              id: 909,
              method: 'session/request_permission',
              params: {
                toolCall: {
                  toolCallId: 't10',
                  kind: 'other',
                  _meta: { 'x.ai/tool': { name: 'custom_exec_tool' } },
                  rawInput: { file_path: path.join(wsDir, 'inside.txt') },
                },
                options: permOptions,
              },
            });
            return;
          }
          if (msg.method === 'session/close') {
            emit({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        });
      },
    };
    return child;
  };

  const harness = createAcpBotHarness({ provider: 'grok', spawnProcess });
  const lane = await harness.open({
    cwd: wsDir,
    projects: [{ path: otherProjDir }],
    model: { slug: 'grok-4.7' },
    accessMode: 'workspace-write',
  });
  const reply = await lane.prompt('Edit inside.txt');
  await lane.close();

  assert.deepEqual(spawnedArgv.slice(0, 4), ['grok', '--permission-mode', 'default', 'agent']);
  assert.ok(seenMethods.includes('session/set_mode'), 'Grok bot lane should set session mode for workspace-write');
  assert.ok(seenMethods.includes('session/close'), 'Grok bot lane should send session/close on teardown');
  assert.equal(reply.ok, true);
  assert.deepEqual(permOutcomes[900], { outcome: 'selected', optionId: 'allow_once' });
  assert.deepEqual(permOutcomes[901], { outcome: 'selected', optionId: 'reject_once' });
  assert.deepEqual(permOutcomes[902], { outcome: 'selected', optionId: 'reject_once' });
  assert.deepEqual(permOutcomes[903], { outcome: 'selected', optionId: 'reject_once' });
  assert.deepEqual(permOutcomes[904], { outcome: 'cancelled' });
  assert.deepEqual(permOutcomes[905], { outcome: 'selected', optionId: 'allow_once' });
  assert.deepEqual(permOutcomes[906], { outcome: 'selected', optionId: 'reject_once' }, 'relative symlink escape must be resolved against cwd and rejected even when other projects exist');
  assert.deepEqual(permOutcomes[907], { outcome: 'selected', optionId: 'reject_once' }, 'spoofed rawInput.tool_name on non-use_tool must be rejected');
  assert.deepEqual(permOutcomes[908], { outcome: 'selected', optionId: 'allow_once' }, 'genuine use_tool wrapper for durango_bot tool must be allowed');
  assert.deepEqual(permOutcomes[909], { outcome: 'selected', optionId: 'reject_once' }, 'unknown/other tool kind must be rejected in workspace-write');
});

await fs.rm(testRoot, { recursive: true, force: true }).catch(() => {});
if (failures) {
  console.error(`\n${failures} bot harness test(s) failed.`);
  process.exit(1);
}
console.log('\nAll bot harness tests passed.');
