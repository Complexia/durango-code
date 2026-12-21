import assert from 'node:assert/strict';
import { app } from 'electron';
import { codexDeliveryError } from '../src/main/codex-delivery.js';
import { createCodexAppServerDriver } from '../src/main/codex-driver.js';
import { codexThreadOperation } from '../src/main/codex-thread-operations.js';
import { createCodexProgress } from '../src/main/codex-progress.js';
import { getCachedProviderUsageLimits, recordCodexLimitUpdate } from '../src/main/provider-usage-limits.js';

const model = { id: 'codex:test', slug: 'test', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'persistent'] };
const run = async (input, replies = {}, { queueContexts, resumeSessionId = 'T', accessMode = 'workspace-write' } = {}) => {
  const wire = [], events = [], sessions = [], errors = [], stats = [];
  const send = (method, params, id) => driver.handleMessage({ method, params: { threadId: 'T', ...params }, id });
  const defaultResult = {
    initialize: { userAgent: 'orion/0.177.3 (test)' },
    'thread/start': { thread: { id: 'T' } },
    'thread/resume': { thread: { id: 'T', historyMode: 'paginated', status: { type: 'idle' } } },
    'thread/fork': { thread: { id: 'fork' } },
    'turn/start': { turn: { id: 'one' } },
    'turn/settings/update': { status: 'applied' },
  };
  const driver = createCodexAppServerDriver({
    model, input: { threadId: 'local', prompt: 'question', ...input }, resumeSessionId, queueContexts,
    accessMode, cwd: process.cwd(),
    child: { stdin: { write(line) {
      const packet = JSON.parse(line);
      wire.push(packet);
      if (packet.id !== undefined && packet.method) queueMicrotask(() => driver.handleMessage({
        id: packet.id, ...(replies[packet.method]?.error ? replies[packet.method]
          : { result: replies[packet.method] ?? defaultResult[packet.method] ?? {} }),
      }));
    } } },
    callbacks: {
      onStats: value => stats.push(value), onText: t => events.push(t), onPlan: () => events.push('plan'), onActivity: () => {},
      onFatal: msg => errors.push(msg), onRunEnd: () => events.push('done'),
      onUserInput: () => {}, onGoal: () => {}, onSessionId: id => sessions.push(id),
    },
  });
  await driver.start();
  return { driver, wire, sessions, events, errors, stats, send, params: method => wire.find(p => p.method === method)?.params };
};

async function test() {
  for (const stall of ['initialize', 'thread/start', 'turn/start']) {
    let accepted = false;
    const methods = [], errors = [];
    const driver = createCodexAppServerDriver({
      model, requestTimeoutMs: 30, accessMode: 'read-only', cwd: process.cwd(),
      input: { prompt: 'test', clientUserMessageId: 'mine' },
      callbacks: {
        onActionAccepted: () => { accepted = true; }, onFatal: msg => errors.push(msg),
        onSessionId() {}, onGoal() {}, onActivity() {},
      },
      child: { stdin: { write(line) {
        const { id, method } = JSON.parse(line);
        methods.push(method);
        if (method === 'turn/start') assert.equal(accepted, true);
        if (method === stall || !id) return;
        const result = method === 'thread/start' ? { thread: { id: 'T' } }
          : method === 'thread/turns/list' ? { data: [{ status: 'completed', items: [{ type: 'userMessage', clientId: 'mine' }] }] } : {};
        queueMicrotask(() => driver.handleMessage({ id, result }));
      } } },
    });
    await driver.start();
    assert.equal(errors.length, 1);
    assert.match(errors[0], stall === 'turn/start' ? /completed the turn/ : /timed out/);
    assert.equal(methods.filter(m => m === 'turn/start').length, stall === 'turn/start' ? 1 : 0);
    await driver.dispose();
  }
  assert.match(await codexDeliveryError({ threadId: 'T', clientUserMessageId: 'mine' },
    async () => ({ data: [{ items: [{ type: 'userMessage', clientId: 'other' }] }] })), /could not confirm/);

  const approved = { prompt: 'Implement the plan.', codexApprovedPlan: 'Final markdown', codexPlan: false };
  const freshSession = { resumeSessionId: null };
  const prepared = await run(approved, { 'thread/prepareApprovedPlan': { prompt: 'Begin implementation.' } }, freshSession);
  assert.deepEqual(prepared.params('thread/prepareApprovedPlan'), { threadId: 'T', markdown: 'Final markdown' });
  assert.equal(prepared.params('turn/start').input[0].text, 'Begin implementation.');
  assert.equal(prepared.params('turn/start').collaborationMode.mode, 'default');
  assert.equal((await run(approved)).params('turn/start'), undefined);
  const unsupported = await run(approved, { 'thread/prepareApprovedPlan': { error: { code: -32601 } } }, freshSession);
  assert.equal(unsupported.params('turn/start').input[0].text, 'Implement the plan.\n\nFinal markdown');
  const failed = await run(approved, { 'thread/prepareApprovedPlan': { error: { message: 'failed' } } }, freshSession);
  assert.equal(failed.params('turn/start'), undefined);
  assert.deepEqual(failed.sessions, []);

  const compact = await run({ codexCompact: true });
  assert.equal(compact.params('thread/resume').excludeTurns, true);
  assert.deepEqual(compact.params('thread/compact/start'), { threadId: 'T' });
  assert.equal(compact.params('turn/start'), undefined);
  assert.deepEqual(compact.events, []);
  compact.send('turn/started', { turn: { id: 'c' } });
  compact.send('turn/completed', { turn: { id: 'c', status: 'completed' } });
  assert.deepEqual(compact.events, ['Context compacted.', 'done']);
  const stopping = await run({ codexCompact: true }, {
    'thread/turns/list': { data: [{ id: 'compacting', status: 'inProgress' }] },
  });
  await stopping.driver.dispose();
  assert.deepEqual(stopping.params('turn/interrupt'), { threadId: 'T', turnId: 'compacting' });
  const fork = await run({ forkSession: true, codexLastTurnId: 'previous' });
  assert.equal(fork.params('thread/fork').lastTurnId, 'previous');
  assert.equal(fork.params('thread/fork').config['features.instant_interrupt'], false);
  assert.equal(fork.params('turn/start').threadId, 'fork');
  assert.deepEqual(fork.sessions, ['fork']);
  const aside = await run({ aside: true });
  assert.equal(aside.params('thread/fork').ephemeral, false);
  assert.equal(aside.params('thread/fork').sandbox, 'read-only');
  assert.deepEqual(aside.sessions, ['fork']);
  assert.equal(aside.params('thread/fork').approvalPolicy, 'never');
  const reply = await run({ aside: true }, { 'thread/fork': { thread: { id: 'reply' } } }, { resumeSessionId: 'fork' });
  assert.equal(reply.params('thread/fork').threadId, 'fork');
  assert.equal(reply.params('turn/start').threadId, 'reply');
  assert.deepEqual(reply.sessions, ['reply']);
  const invalid = await run({ forkSession: true }, { 'thread/fork': { thread: { id: 'T' } } });
  assert.equal(invalid.params('turn/start'), undefined);
  assert.equal(invalid.errors.length, 1);

  const standing = 'Use Bun.\n\n[Provider instructions — Codex]\nBe concise.\n\n[Model instructions — Test]\nInclude examples.';
  const settingsInput = { codexStandingInstructions: standing, providerOptions: { codexDeveloperInstructions: 'Separate config' } };
  const queueContexts = new Map();
  const fresh = await run(settingsInput, {}, { resumeSessionId: null, queueContexts });
  assert.equal(fresh.params('thread/start').config.developer_instructions, 'Separate config');
  assert.equal(fresh.params('thread/start').config['features.instant_interrupt'], false);
  const first = fresh.params('turn/start');
  assert.deepEqual(first.input, [{ type: 'text', text: 'question' }]);
  const preferences = first.additionalContext['durango-preferences'];
  assert.equal(preferences.kind, 'application');
  assert.match(preferences.value, /explicit user requests override/);
  assert.ok(preferences.value.endsWith(standing));
  const withTools = await run({
    ...settingsInput,
    orionMcp: { command: 'example', args: [] },
    providerOptions: { browserUseMode: 'builtin' },
  });
  const toolsContext = withTools.params('turn/start').additionalContext;
  assert.equal(toolsContext['durango-tools'].kind, 'application');
  assert.deepEqual(toolsContext['durango-preferences'], preferences);
  const withApps = {
    orionMcp: { command: 'example', args: [], onDemandAppNames: ['futuremail', 'durango-notion'] },
    providerOptions: { browserUseMode: 'builtin' },
  };
  const guidance = async (input, mode) => (await run(input, {}, { accessMode: mode }))
    .params('turn/start').additionalContext['durango-tools']?.value ?? '';
  const base = toolsContext['durango-tools'].value;
  const note = await guidance(withApps);
  assert.match(note, /^On-demand MCP apps \[futuremail, durango-notion\].*load_tools.*query.*before browsing.*call_app_tool/);
  assert.ok(note.endsWith(base));
  assert.doesNotMatch(await guidance(withApps, 'read-only'), /futuremail/);
  const many = await guidance({ ...withApps, orionMcp: {
    ...withApps.orionMcp, onDemandAppNames: ['untrusted\ntext', ...Array.from({ length: 100 }, (_, i) => 'app-' + i)],
  } });
  assert.doesNotMatch(many.slice(0, many.length - base.length), /untrusted|app-99/);
  assert.match(many, /load_tools\(\{\}\) lists all/);
  assert.ok(many.length - base.length < 360);

  // Queue handoff can only inherit the exact same context. The stub returns
  // no queue data so the unchanged case falls back after checking the queue.
  const queued = { ...settingsInput, codexQueued: true, clientUserMessageId: 'queued' };
  const same = await run(queued, {}, { queueContexts });
  assert.ok(same.params('thread/queue/list'));
  const changed = await run({ ...queued, codexStandingInstructions: 'Prefer brevity.' }, {}, { queueContexts });
  assert.equal(changed.params('thread/queue/list'), undefined);
  assert.ok(changed.params('turn/start').additionalContext['durango-preferences'].value.endsWith('Prefer brevity.'));
  const cleared = await run({ ...queued, codexStandingInstructions: '  ' }, {}, { queueContexts });
  assert.equal(cleared.params('thread/queue/list'), undefined);
  const reset = cleared.params('turn/start').additionalContext['durango-preferences'];
  assert.match(reset.value, /Disregard all earlier/);
  const cold = await run({ codexStandingInstructions: '' });
  assert.deepEqual(cold.params('turn/start').additionalContext['durango-preferences'], reset);
  const empty = await run({ codexStandingInstructions: '' }, {}, { resumeSessionId: null, queueContexts });
  assert.deepEqual(empty.params('turn/start').additionalContext, {});
  const stillEmpty = await run({ ...queued, codexStandingInstructions: '' }, {}, { queueContexts });
  assert.ok(stillEmpty.params('thread/queue/list'));
  assert.deepEqual(stillEmpty.params('turn/start').additionalContext, {});

  const legacy = await run(settingsInput, { initialize: { userAgent: 'orion/0.176.0 (test)' } });
  const legacyTurn = legacy.params('turn/start');
  assert.equal(legacyTurn.additionalContext, undefined);
  assert.ok(legacyTurn.input[0].text.endsWith(standing + '\n[/Orion general instructions]\n\nquestion'));

  const plan = await run({ codexPlan: true });
  const start = plan.params('turn/start');
  assert.equal(start.collaborationMode.mode, 'plan');
  assert.equal(start.input[0].text, 'question');
  assert.ok(start.additionalContext);
  plan.send('item/plan/delta', { itemId: 'p', delta: 'steps' });
  plan.send('item/completed', { item: { type: 'plan', id: 'p', text: 'steps' } });
  assert.deepEqual(plan.events, ['steps', 'plan']);
  const resumed = await run({}, { 'thread/resume': { thread: { id: 'T' }, collaborationMode: { mode: 'plan' } } });
  assert.equal(resumed.params('thread/resume').config['features.instant_interrupt'], false);
  assert.equal(resumed.params('turn/start').collaborationMode.mode, 'default');

  const opts = { providerOptions: { codexAskForApproval: true, codexStepSwitching: true } };
  const approval = await run(opts);
  assert.equal(approval.params('thread/resume').approvalPolicy, 'on-request');
  const settings = { threadId: 'local', model, effort: 'low', tier: 'default' };
  assert.equal((await approval.driver.changeStepSettings(settings)).ok, true);
  assert.equal(approval.params('turn/settings/update').turnId, 'one');
  const persistent = await run({ ...opts, codexReasoningEffort: 'persistent' });
  assert.equal(persistent.params('turn/start').effort, 'persistent');
  const livePersistence = { ...settings, effort: 'persistent', persistenceCeiling: 'read-only' };
  assert.equal((await approval.driver.changeStepSettings(livePersistence)).ok, false, 'cannot extend work above the dispatch ceiling');
  assert.equal((await approval.driver.changeStepSettings({ ...livePersistence, persistenceCeiling: 'workspace-write' })).ok, true);
  assert.equal(approval.wire.at(-1).params.effort, 'persistent');
  assert.equal(approval.wire.filter(row => row.method === 'turn/start').length, 1);
  assert.equal((await resumed.driver.changeStepSettings({ ...livePersistence, persistenceCeiling: 'full-access' })).ok, false);
  const unavailable = await run(opts, { 'turn/settings/update': { status: 'targetUnavailable' } });
  assert.equal((await unavailable.driver.changeStepSettings(settings)).ok, false);
  const usage = (run, totalTokens) => run.send('thread/tokenUsage/updated', {
    turnId: 'one', tokenUsage: { total: { totalTokens } },
  });
  usage(approval, 5);
  const changedSettings = { ...settings, model: { ...model, id: 'codex:next', slug: 'next' } };
  assert.ok((await approval.driver.changeStepSettings(changedSettings)).ok);
  usage(approval, 12);
  usage(approval, 14);
  assert.deepEqual(approval.stats.at(-1), { modelId: 'codex:next', totalTokens: 14,
    codexUsageBoundaries: [{ modelId: model.id, totalTokens: 5 }] });
  assert.equal((await unavailable.driver.changeStepSettings(changedSettings)).ok, false);
  usage(unavailable, 7);
  assert.equal(unavailable.stats.at(-1).modelId, model.id);
  approval.send('item/commandExecution/requestApproval', { turnId: 'another', command: 'test' }, 40);
  assert.equal(approval.wire.at(-1).result.decision, 'decline');
  approval.send('item/commandExecution/requestApproval', { turnId: 'one', command: 'test' }, 41);
  assert.equal(approval.driver.getUserInputs()[0].approval.command, 'test');
  assert.equal(approval.driver.answerUserInput(41, { permission: ['Allow for this thread'] }), false);
  assert.equal(approval.driver.answerUserInput(41, { permission: ['Allow once'] }), true);
  assert.equal(approval.wire.at(-1).result.decision, 'accept');
  assert.equal(approval.driver.answerUserInput(41, { permission: ['Allow once'] }), false);
  approval.send('item/fileChange/requestApproval', { turnId: 'one', grantRoot: '/tmp' }, 42);
  await approval.driver.dispose();
  assert.ok(approval.wire.some(p => p.id === 42 && p.result?.decision === 'decline'));

  for (const id of ['one', 'another']) {
    const race = await run({}, { 'thread/turns/list': { data: [{ id, status: 'failed',
      items: [{ type: 'userMessage' }, { type: 'userMessage' }] }] } });
    race.send('turn/completed', { turn: { id: 'one', status: 'failed',
      error: { message: 'Full', codexErrorInfo: 'contextWindowExceeded' } } });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(race.params('thread/turns/list'));
    assert.equal(race.params('thread/revert'), undefined);
    assert.equal(race.errors.length, 1);
  }
  const original = { type: 'userMessage', clientId: 'client', content: [{ type: 'text', text: 'question' }] };
  for (const item of [original, { ...original, clientId: 'stale' }, { ...original, content: [{ type: 'text', text: 'other' }] }]) {
    const race = await run({ clientUserMessageId: 'client' }, {
      'thread/turns/list': { data: [{ id: 'one', status: 'failed', items: [item] }] },
    });
    race.send('turn/completed', { turn: { id: 'one', status: 'failed',
      error: { message: 'Full', codexErrorInfo: 'contextWindowExceeded' } } });
    if (item === original) race.send('turn/started', { turn: { id: 'different' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(race.params('thread/revert'), undefined);
  }
  const active = await run({}, { 'thread/backgroundTerminals/list': { data: [] } });
  const list = { action: 'terminals', threadId: 'local', sessionId: 'T' };
  assert.equal(active.driver.threadCommand({ ...list, sessionId: 'other' }), null);
  assert.equal((await active.driver.threadCommand(list)).ok, true);
  assert.equal(active.params('thread/backgroundTerminals/list').threadId, 'T');
  const updates = [];
  const live = createCodexProgress(a => updates.push(a));
  live.update({ key: 'cmd', kind: 'execute', title: 'Test' }, false);
  live.notify('item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'x'.repeat(50000) });
  live.notify('item/commandExecution/terminalInteraction', { itemId: 'cmd', stdin: 'private input' });
  live.notify('turn/diff/updated', { turnId: 'one', diff: 'patch' });
  assert.equal(updates.length, 0);
  live.finish();
  assert.equal(updates.length, 2);
  assert.ok(updates[0].output.length < 17000);
  assert.ok(!JSON.stringify(updates).includes('private input'));
  const calls = [];
  const request = async (method, params) => {
    calls.push({ method, params });
    return { result: { terminated: true } };
  };
  assert.ok((await codexThreadOperation(request, { action: 'terminate', processId: '10', sessionId: 'T' })).ok);
  assert.deepEqual(calls[0], { method: 'thread/backgroundTerminals/terminate', params: { threadId: 'T', processId: '10' } });
  assert.equal((await codexThreadOperation(request, { action: 'unknown' })).ok, false);
  assert.equal(calls.length, 1);
  assert.equal((await codexThreadOperation(request, { action: 'voice' })).ok, false);
  assert.deepEqual(calls[1], { method: 'thread/realtime/listVoices', params: {} });
  const voices = { v1: ['cove'], v2: ['marin', 'cove'], v3: ['marin', null] };
  const voice = await codexThreadOperation(async () => ({ result: { voices } }), { action: 'voice' });
  assert.deepEqual(voice, { ok: true, text: 'cove, marin' });
  recordCodexLimitUpdate({ primary: { usedPercent: 40 }, secondary: { usedPercent: 80 } });
  recordCodexLimitUpdate({ primary: { usedPercent: 50 } });
  assert.equal(getCachedProviderUsageLimits().codex.value.secondary.used_percent, 80);
  assert.equal(getCachedProviderUsageLimits().codex.value.primary.used_percent, 50);
}

test().then(() => { console.log('Native Codex lifecycle and progress checks passed'); app.exit(0); })
  .catch(error => { console.error(error); app.exit(1); });
