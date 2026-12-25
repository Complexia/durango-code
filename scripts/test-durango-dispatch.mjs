// The Durango client's dispatch methods (src/main/durango-client.js) and
// the Durango Chat dispatch worker (src/main/durango-dispatch.js), against a
// fake Durango server on localhost. Also the renderer's dispatch outcome helper.
//
//   node --no-warnings --experimental-strip-types scripts/test-durango-dispatch.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { claimRemoteThreadStart, remoteAgentSettingsPatch, remoteThreadAccess } from '../src/app/remote-control-policy.ts';
import { codexReasoningEffortForModel } from '../src/main/models.js';
import { createDispatchRendererCommandRequester } from '../src/main/headless-dispatch.js';
import { DurangoError, createDurangoClient } from '../src/main/durango-client.js';
import {
  DISPATCH_SUMMARY_MAX_CHARS,
  buildDispatchPrompt,
  buildMachinePayload,
  capThreadAccessMode,
  clampDispatchAccessMode,
  createDispatchWorker,
  dispatchSourceLabel,
  normalizeDispatchSettings,
  resolveDispatchProject,
  resolveFollowUpProject,
  SOURCE_CHECKOUT_CAPABILITY,
  API_SOURCE_CHECKOUT_CAPABILITY,
  canCheckoutDispatch,
  registeredModels,
  resolveDispatchModel,
  dispatchEffort,
  answeredRequestSummary,
  isSteerableDispatchModel,
} from '../src/main/durango-dispatch.js';
import { checkoutFolderName, chooseCheckoutDir, cliSupportsClone, createSourceCheckout, sourceCheckoutRoot } from '../src/main/source-checkout.js';
import { linuxPasswordStore } from '../src/main/linux-password-store-policy.js';
import {
  BOT_TASK_SUMMARY_MAX_CHARS,
  DISPATCH_STUCK_AFTER_MS,
  DISPATCH_SUMMARY_MAX_CHARS as RENDERER_DISPATCH_SUMMARY_MAX_CHARS,
  activityToolName,
  applyBotThreadTurnReported,
  botThreadOwner,
  botThreadTurnLiveRunAt,
  botThreadTurnOutcome,
  botThreadTurnReportSeq,
  botThreadTurnStateAfterEdit,
  dispatchRunFinalText,
  durangoDispatchHasNewRuns,
  stampNextBotThreadTurn,
  isActiveDispatch,
  durangoDispatchLiveRun,
  durangoDispatchLiveRunAt,
  durangoDispatchOutcome,
  dispatchSummaryText,
  pendingInputText,
  runWaitsOnItself,
  safeApprovalReason,
  startDurangoDispatchNotices,
  startDurangoDispatchReporter,
  userActionText,
} from '../src/app/durangoDispatch.ts';
import { clipMiddle, compactFileLinks } from '../src/report-clip.js';
import { extractActivitiesFromJsonEvent } from '../src/main/stream-adapters.js';

const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-durango-dispatch-'));

// --- Fake Durango (and legacy Durango Code web) server -------------------------------

const createFakeServer = () => {
  const requests = [];
  const handlers = new Map(); // "METHOD /path" -> queue of (req, body, url) => { status, json?, body?, headers? }
  const fallbacks = new Map(); // "METHOD /path" -> handler used when the queue is empty
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {}
    const url = new URL(req.url, 'http://localhost');
    const key = `${req.method} ${url.pathname}`;
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization ?? null, body });
    const queue = handlers.get(key);
    const handler = queue?.length ? queue.shift() : fallbacks.get(key);
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `no handler for ${key}`, type: 'invalid_request_error', code: 'not_found' } }));
      return;
    }
    const result = await handler(req, body, url);
    res.writeHead(result.status ?? 200, { ...(result.json !== undefined ? { 'content-type': 'application/json' } : {}), ...(result.headers ?? {}) });
    res.end(result.json !== undefined ? JSON.stringify(result.json) : result.body ?? '');
  });
  return {
    requests,
    on(method, pathname, ...queued) {
      const key = `${method} ${pathname}`;
      handlers.set(key, [...(handlers.get(key) ?? []), ...queued]);
    },
    always(method, pathname, handler) {
      fallbacks.set(`${method} ${pathname}`, handler);
    },
    reset() {
      requests.length = 0;
      handlers.clear();
      fallbacks.clear();
    },
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
};

const durangoErrorBody = (message, code) => ({ error: { message, type: 'invalid_request_error', code } });

// Each test gets its own server.
let server = createFakeServer();
let base = await server.listen();

const session = { value: { token: 'desktop-session', user: { id: 'user_1' } } };
// Bound to the server that is current now, so a stopped worker's late heartbeat never reaches a later test's.
const createClient = () => {
  const baseUrl = base;
  return createDurangoClient({
    credentials: {
      async get() {
        return { key: 'dgo_test', keyId: 'key_1', baseUrl };
      },
      async refresh() {
        return { key: 'dgo_test2', keyId: 'key_2', baseUrl };
      },
      async peek() {
        return { key: 'dgo_test', keyId: 'key_1', baseUrl };
      },
    },
    readSession: async () => session.value,
    isPackaged: () => false,
    webOrigin: () => baseUrl,
  });
};

let client = createClient();

let failures = 0;
const liveWorkers = new Set();
const test = async (name, fn) => {
  await server.close();
  server = createFakeServer();
  base = await server.listen();
  client = createClient();
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`not ok - ${name}`);
    console.error(error);
  } finally {
    // A failed assertion must not leave a claim loop running into the next test.
    for (const worker of liveWorkers) worker.stop();
    await Promise.all([...liveWorkers].map((worker) => worker.idle()));
    liveWorkers.clear();
  }
};

try {
  // ======================================================================================
  // Dispatch: pure helpers
  // ======================================================================================

  const projects = [
    { id: 'p1', name: 'futuremail', path: '/code/futuremail', repoId: 'repo_fm' },
    { id: 'p2', name: 'Billing', path: '/code/billing', repoId: null },
    { id: 'p3', name: 'secret', path: '/code/secret', repoId: 'repo_secret' },
  ];

  await test('machine registration payload: stable id, name, platform, allowlisted projects with repoId|null', () => {
    const payload = buildMachinePayload({ machineId: 'dev-1', name: 'Complexia MacBook', platform: 'darwin', projects, allowedProjectIds: ['p1', 'p2'] });
    assert.deepEqual(payload, {
      machineId: 'dev-1',
      name: 'Complexia MacBook',
      platform: 'darwin',
      projects: [
        { id: 'p1', name: 'futuremail', repoId: 'repo_fm' },
        { id: 'p2', name: 'Billing', repoId: null },
      ],
      capabilities: ['thread-follow-up', 'model-choice', 'project-notes', 'access-modes', 'dispatch-stop', 'persistent-mode', 'thread-access-change', 'live-steer'],
      models: [],
    });
    assert.equal(buildMachinePayload({ machineId: 'd', name: '', platform: 'darwin', projects }).projects.length, 3, 'null allowlist = all projects');
    assert.equal(buildMachinePayload({ machineId: 'd', name: '  ', platform: '', projects: [] }).name, 'Mac');
  });

  await test('project resolution: repoId, then id, then name; unknown and not-allowlisted fail clearly', () => {
    assert.equal(resolveDispatchProject({ project: { repoId: 'repo_fm', name: 'other' } }, projects).project.id, 'p1');
    assert.equal(resolveDispatchProject({ project: { id: 'p2' } }, projects).project.id, 'p2');
    assert.equal(resolveDispatchProject({ project: { name: 'BILLING' } }, projects).project.id, 'p2', 'case-insensitive name');
    assert.equal(resolveDispatchProject({ project: { repoId: 'repo_unknown', name: 'futuremail' } }, projects).project.id, 'p1', 'repo miss falls back to name');
    const missing = resolveDispatchProject({ project: { name: 'nope' } }, projects);
    assert.equal(missing.ok, false);
    assert.match(missing.error, /no project matching "nope"/);
    const blocked = resolveDispatchProject({ project: { repoId: 'repo_secret' } }, projects, ['p1']);
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /"secret" is not allowed to run agents from Durango on this Mac/);
    const none = resolveDispatchProject({ project: { id: null, name: null, repoId: null } }, projects);
    assert.equal(none.ok, false);
    assert.match(none.error, /did not say which project/);
  });

  await test('access mode never exceeds the configured ceiling', () => {
    assert.equal(clampDispatchAccessMode('ask', 'full-access'), 'read-only');
    assert.equal(clampDispatchAccessMode('read-only', 'full-access'), 'read-only');
    assert.equal(clampDispatchAccessMode('read-only', 'workspace-write'), 'read-only');
    assert.equal(clampDispatchAccessMode('workspace-write', 'full-access'), 'workspace-write');
    assert.equal(clampDispatchAccessMode('workspace-write', 'workspace-write'), 'workspace-write');
    assert.equal(clampDispatchAccessMode('workspace-write', 'read-only'), 'read-only');
    assert.equal(clampDispatchAccessMode('full-access', 'full-access'), 'full-access');
    assert.equal(clampDispatchAccessMode('full-access', 'workspace-write'), 'workspace-write');
    assert.equal(clampDispatchAccessMode('full-access', 'read-only'), 'read-only');
    assert.equal(clampDispatchAccessMode('auto-edit', 'read-only'), 'read-only');
    assert.equal(clampDispatchAccessMode('auto-edit', 'workspace-write'), 'workspace-write');
    assert.equal(clampDispatchAccessMode('auto-edit', 'full-access'), 'full-access', 'auto-edit gets the Mac limit');
    assert.equal(clampDispatchAccessMode('ask', 'workspace-write'), 'read-only');
    assert.equal(clampDispatchAccessMode(null, 'workspace-write'), 'workspace-write');
    assert.equal(clampDispatchAccessMode(null, 'bogus'), 'read-only');
    assert.equal(clampDispatchAccessMode('bogus', 'full-access'), 'read-only', 'unknown access mode fails closed');
    assert.equal(normalizeDispatchSettings({}).accessMode, 'read-only', 'default is the most conservative mode');
    assert.equal(normalizeDispatchSettings({}).enabled, false, 'off by default');
    assert.equal(normalizeDispatchSettings({}).maxRunning, null, 'no limit by default');
    assert.equal(normalizeDispatchSettings({ maxConcurrent: 1 }).maxRunning, null, 'the old 1/2 setting is dropped');
    assert.equal(normalizeDispatchSettings({ maxRunning: 4 }).maxRunning, 4);
    assert.equal(normalizeDispatchSettings({ maxRunning: 0 }).maxRunning, null);
  });

  await test('Chat starts and follow-ups pass the user brief verbatim, with provenance kept out of the prompt', () => {
    const sourceChat = { threadId: 'chat', url: 'https://durango.sh/c/abc' };
    const prompt = '  Follow these steps:\n\n    preserve indentation\n';
    const chat = { origin: 'chat', sourceChat, prompt };
    assert.equal(buildDispatchPrompt(chat), prompt);
    assert.equal(buildDispatchPrompt({ ...chat, threadId: 't1' }), prompt);
    assert.equal(buildDispatchPrompt({ ...chat, bot: 'Scout' }), '[Started from your bot Scout: https://durango.sh/c/abc]\n\n' + prompt);
    assert.equal(buildDispatchPrompt({ ...chat, botId: 'b1' }), '[Started from your bot: https://durango.sh/c/abc]\n\n' + prompt);
    assert.equal(buildDispatchPrompt({ ...chat, origin: 'api' }), '[Started from the Durango API: https://durango.sh/c/abc]\n\n' + prompt.trim());
  });

  await test('dispatches without a conversation keep their provenance header', () => {
    assert.equal(
      buildDispatchPrompt({ prompt: ' fix it ', sourceChat: { url: 'https://durango.sh/c/abc' } }),
      '[Started from Durango Chat: https://durango.sh/c/abc]\n\nfix it'
    );
    const prompt = '  Follow these steps:\n\n    preserve indentation\n';
    assert.equal(buildDispatchPrompt({ origin: 'chat', prompt, threadId: 't1' }), '[Sent from Durango Chat]\n\n' + prompt);
    assert.equal(buildDispatchPrompt({ prompt: 'x', sourceChat: null }), '[Started from Durango Chat]\n\nx');
  });

  // ======================================================================================
  // Dispatch worker against the fake server
  // ======================================================================================

  const nextTick = () => new Promise((resolve) => setTimeout(resolve, 5));
  const waitUntil = async (predicate, label, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await nextTick();
    }
  };
  const dispatchWire = (overrides = {}) => ({
    id: 'disp_1',
    prompt: 'Fix the signup bug',
    project: { id: null, name: 'futuremail', repoId: 'repo_fm' },
    modelId: null,
    accessMode: 'auto-edit',
    sourceChat: { threadId: 'chat1', messageId: 'm1', url: 'https://durango.sh/c/chat1' },
    createdAt: '2026-10-13T00:00:00.000Z',
    ...overrides,
  });

  const makeWorker = (overrides = {}) => {
    const calls = { starts: [], stops: [], notifications: [], sleeps: [] };
    const worker = createDispatchWorker({
      client,
      getMachineId: async () => 'device-uuid-1',
      getMachineName: () => 'Test Mac',
      platform: 'darwin',
      isSignedIn: async () => Boolean(session.value),
      startRun: async (input) => {
        calls.starts.push(input);
        return overrides.startResult ?? { ok: true, threadId: `thread-${calls.starts.length}`, threadTitle: 'Fix signup' };
      },
      stopRun: async (threadId) => {
        calls.stops.push(threadId);
      },
      notify: (payload) => calls.notifications.push(payload),
      // Fast, abortable sleeps; delays are recorded for the backoff check.
      sleep: (ms, signal) =>
        new Promise((resolve) => {
          calls.sleeps.push(ms);
          if (signal?.aborted) return resolve();
          const timer = setTimeout(resolve, 2);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        }),
      random: () => 0.5,
      heartbeatMs: overrides.heartbeatMs ?? 60_000,
      reportRetryDelaysMs: [1],
      log: () => {},
      ...overrides.deps,
    });
    liveWorkers.add(worker);
    return { worker, calls };
  };

  const claimsSoFar = () => server.requests.filter((request) => request.path === '/api/v1/code/dispatches/claim');
  const reports = (id = 'disp_1') => server.requests.filter((request) => request.path === `/api/v1/code/dispatches/${id}`).map((request) => request.body);

  for (const [ceiling, requested, threadAccess, expected] of [
    ['full-access', 'full-access', null, 'full-access'],
    ['workspace-write', 'full-access', null, 'workspace-write'],
    ['read-only', 'full-access', null, 'read-only'],
    ['full-access', 'read-only', null, 'read-only'],
    ['full-access', null, 'read-only', 'read-only'],
    ['workspace-write', null, 'full-access', 'workspace-write'],
  ]) {
    await test(`Chat dispatch starts with ${expected} (request ${requested}, thread ${threadAccess}, ceiling ${ceiling})`, async () => {
      const threadId = threadAccess ? 'existing' : null;
      const dispatch = dispatchWire({ origin: 'chat', threadId, accessMode: requested, prompt: 'Investigate signup' });
      server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
      server.on('POST', '/api/v1/code/dispatches/claim', () => ({ json: { dispatch } }));
      server.always('POST', '/api/v1/code/dispatches/disp_1', () => ({ json: { ok: true } }));
      const { worker, calls } = makeWorker({
        deps: { getThread: async () => ({ projectId: 'p1', accessMode: threadAccess }) },
      });
      worker.configure({ settings: { enabled: true, accessMode: ceiling, maxRunning: 1 }, projects });
      worker.accountChanged(true);
      await waitUntil(() => reports().length, 'dispatch report');
      assert.equal(reports()[0].status, 'running');
      assert.equal(calls.starts[0].threadId, threadId);
      assert.equal(calls.starts[0].accessMode, expected);
    });
  }

  for (const scenario of ['delivered', 'unconfirmed', 'denied', 'revoked', 'failed']) {
    await test(`Chat steer at the run limit: ${scenario}, no new turn, settings change or interrupt`, async () => {
      const actions = [];
      const injected = [];
      const commands = [];
      const settings = { enabled: true, accessMode: 'workspace-write', maxRunning: 1 };
      const offer = { steerId: 'receipt', runId: 'run', threadId: 'test', message: 'Consult another model.' };
      const path = '/api/v1/code/dispatches/disp_1';
      let offered = false;
      server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
      server.on('POST', '/api/v1/code/dispatches/claim', () => ({ json: { dispatch: dispatchWire() } }));
      server.always('POST', path, (_req, body) => {
        if (!body.steerRunId || actions.length) return { json: { ok: true } };
        if (!offered) {
          offered = true;
          return { json: { ok: true, steer: { ...offer, runId: 'replacement' } } };
        }
        return { json: { ok: true, steer: offer } };
      });
      server.always('POST', path + '/steer', (_req, body) => {
        actions.push(body.action);
        if (scenario === 'revoked' && body.action === 'claim') {
          worker.configure({ settings: { ...settings, accessMode: 'read-only' }, projects });
        }
        if (body.action === 'delivered' && actions.length === 2) return { status: 503, json: {} };
        return { json: { ok: scenario !== 'denied' } };
      });
      const bridge = createDispatchRendererCommandRequester({
        dispatchRemoteCommand({ command, commandId }) {
          commands.push(command);
          void (async () => {
            const { ok } = await bridge.claim({ commandId });
            if (ok) injected.push(command.prompt);
            bridge.resolve({ commandId, threadId: command.threadId, ok: ok && scenario === 'delivered',
              deliveryUnconfirmed: ok && scenario === 'unconfirmed' });
          })();
          return 1;
        },
      });
      const { worker, calls } = makeWorker({
        heartbeatMs: 10,
        startResult: { ok: true, threadId: 'test', steerRunId: 'run', modelId: 'codex:test',
          accessMode: 'workspace-write', reasoningEffort: 'high' },
        deps: { steerRun: (command, authorized, commit) => bridge.request(command, 500, authorized, commit) },
      });
      worker.configure({ settings, projects });
      worker.accountChanged(true);
      await waitUntil(() => actions.length >= (scenario === 'delivered' ? 3 : 2), 'steer receipt');
      assert.deepEqual(commands, [{ kind: 'steerTurn', threadId: 'test', runId: 'run', projectId: 'p1',
        liveDispatchId: 'disp_1', prompt: offer.message, clientUserMessageId: 'receipt', callerAccessMode: 'workspace-write' }]);
      assert.deepEqual(actions, scenario === 'delivered' ? ['claim', 'delivered', 'delivered']
        : ['claim', scenario === 'denied' ? 'rejected' : scenario === 'revoked' ? 'failed' : scenario]);
      assert.deepEqual(injected, ['revoked', 'denied'].includes(scenario) ? [] : [offer.message]);
      assert.equal(calls.starts.length, 1);
      assert.equal(calls.stops.length, 0);
      assert.equal(worker.getState().running.length, 1);
    });
  }

  await test('isSteerableDispatchModel matches steerable providers only', async () => {
    for (const modelId of ['antigravity:gemini-4-neon', 'claude:claude-opus-5-5', 'fx:default', 'codex:test']) {
      assert.equal(isSteerableDispatchModel(modelId), true, `${modelId} should be steerable`);
    }
    for (const modelId of ['grok:grok-4', 'cursor:auto', 'kimi:k2', 'muse:m1', 'opencode:default', 'invalid', '', null]) {
      assert.equal(isSteerableDispatchModel(modelId), false, `${String(modelId)} should not be steerable`);
    }
  });

  // Repro: active Antigravity, Claude, and fx Chat dispatches report steerRunId and accept live steer offers.
  for (const modelId of ['antigravity:gemini-4-neon', 'claude:claude-opus-5-5', 'fx:default']) {
    await test(`Chat steer reports steerRunId and delivers offer for ${modelId}`, async () => {
      const actions = [];
      const injected = [];
      const offer = { steerId: 'receipt-1', runId: 'run-steer', threadId: 'desk-1', message: 'Check edge cases too.' };
      const path = '/api/v1/code/dispatches/disp_1';
      server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
      server.on('POST', '/api/v1/code/dispatches/claim', () => ({ json: { dispatch: dispatchWire({ modelId }) } }));
      server.always('POST', path, (_req, body) => {
        if (!body.steerRunId || actions.length) return { json: { ok: true } };
        return { json: { ok: true, steer: offer } };
      });
      server.always('POST', path + '/steer', (_req, body) => {
        actions.push(body.action);
        return { json: { ok: true } };
      });
      const bridge = createDispatchRendererCommandRequester({
        dispatchRemoteCommand({ command, commandId }) {
          void (async () => {
            const { ok } = await bridge.claim({ commandId });
            if (ok) injected.push(command.prompt);
            bridge.resolve({ commandId, threadId: command.threadId, ok });
          })();
          return 1;
        },
      });
      const { worker } = makeWorker({
        heartbeatMs: 10,
        startResult: { ok: true, threadId: 'desk-1', steerRunId: 'run-steer', modelId,
          accessMode: 'workspace-write', reasoningEffort: 'high' },
        deps: { steerRun: (command, authorized, commit) => bridge.request(command, 500, authorized, commit) },
      });
      worker.configure({ settings: { enabled: true, accessMode: 'workspace-write', maxRunning: 1 }, projects });
      worker.accountChanged(true);
      await waitUntil(() => actions.length >= 2, `steer receipt for ${modelId}`);
      assert.deepEqual(actions, ['claim', 'delivered'], `delivered steer for ${modelId}`);
      assert.deepEqual(injected, [offer.message], `injected steer for ${modelId}`);
    });
  }

  await test('Chat steer omits steerRunId for non-steerable providers', async () => {
    const reportedBodies = [];
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.on('POST', '/api/v1/code/dispatches/claim', () => ({ json: { dispatch: dispatchWire({ modelId: 'grok:grok-4' }) } }));
    server.always('POST', '/api/v1/code/dispatches/disp_1', (_req, body) => {
      reportedBodies.push(body);
      return { json: { ok: true } };
    });
    const { worker } = makeWorker({
      heartbeatMs: 10,
      startResult: { ok: true, threadId: 'desk-grok', steerRunId: 'run-grok', modelId: 'grok:grok-4',
        accessMode: 'workspace-write', reasoningEffort: 'high' },
      deps: { steerRun: async () => ({ ok: true }) },
    });
    worker.configure({ settings: { enabled: true, accessMode: 'workspace-write', maxRunning: 1 }, projects });
    worker.accountChanged(true);
    await waitUntil(() => reportedBodies.some((body) => body.status === 'running'), 'grok running report');
    assert.equal(reportedBodies.find((body) => body.status === 'running')?.steerRunId, undefined);
  });

  await test('claim loop: registers, long-polls, null results keep polling, dispatch starts a run and reports running', async () => {
    let claims = 0;
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async (_req, body) => {
      claims += 1;
      assert.equal(body.machineId, 'device-uuid-1');
      assert.equal(body.waitMs, 25_000);
      if (claims === 3) return { json: { dispatch: dispatchWire() } };
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { json: { dispatch: null } };
    });
    server.always('POST', '/api/v1/code/dispatches/disp_1', () => ({ json: { ok: true } }));
    const { worker, calls } = makeWorker();
    worker.configure({ settings: { enabled: true, accessMode: 'workspace-write', modelId: 'claude:claude-fable-5-1', maxRunning: 1 }, projects });
    assert.equal(server.requests.length, 0, 'never polls while signed out');
    worker.accountChanged(true);
    // The server logs the report before answering; the notification follows the answer.
    await waitUntil(() => calls.notifications.length === 1, 'running report + notification');
    const registration = server.requests.find((request) => request.path === '/api/v1/code/machines');
    assert.deepEqual(registration.body, {
      ...buildMachinePayload({ machineId: 'device-uuid-1', name: 'Test Mac', platform: 'darwin', projects }),
      listener: { inFlight: 0, maxRunning: 1, ready: true, threadIds: [] },
    });
    assert.equal(registration.auth, 'Bearer dgo_test');
    assert.equal(calls.starts.length, 1);
    assert.equal(calls.starts[0].project.id, 'p1', 'matched by repoId');
    assert.equal(calls.starts[0].accessMode, 'workspace-write', 'auto-edit within a workspace-write ceiling');
    assert.equal(calls.starts[0].modelId, 'claude:claude-fable-5-1', 'falls back to the configured default model');
    assert.equal(calls.starts[0].prompt, 'Fix the signup bug');
    assert.equal(calls.starts[0].dispatch.sourceChat.url, 'https://durango.sh/c/chat1');
    assert.deepEqual(reports()[0], { status: 'running', codeThreadId: 'thread-1', codeThreadTitle: 'Fix signup', machineId: 'device-uuid-1' });
    assert.equal(calls.notifications.length, 1);
    assert.equal(calls.notifications[0].project.name, 'futuremail');
    assert.equal(worker.getState().running.length, 1);
    // maxRunning 1: no further claims while the run is active.
    const claimsWhileBusy = claimsSoFar().length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(claimsSoFar().length, claimsWhileBusy, 'at the concurrency limit the loop stops claiming');
    assert.equal(worker.getState().status, 'busy');
    const capacity = server.requests.filter(request => request.path === '/api/v1/code/machines').at(-1).body.listener;
    assert.equal(capacity.inFlight, 1);
    assert.equal(capacity.maxRunning, 1);

    // The renderer reports the outcome; the summary is capped by trimming only the middle.
    const long = 'OPENING SUMMARY: ' + 'x'.repeat(5_000) + ' CLOSING RESULT';
    const settled = await worker.settle({ dispatchId: 'disp_1', threadId: 'thread-1', outcome: 'finished', summary: long });
    assert.equal(settled.ok, true);
    const finished = reports().at(-1);
    assert.equal(finished.status, 'finished');
    assert.equal(finished.codeThreadId, 'thread-1');
    assert.equal(finished.machineId, 'device-uuid-1');
    assert.equal(DISPATCH_SUMMARY_MAX_CHARS, 4_000);
    assert.ok(finished.summary.length <= DISPATCH_SUMMARY_MAX_CHARS);
    assert.ok(finished.summary.startsWith('OPENING SUMMARY:'), 'keeps opening summary');
    assert.ok(finished.summary.endsWith('CLOSING RESULT'), 'keeps closing result');
    assert.match(finished.summary, /…\[middle trimmed: [\d,]+ chars omitted\]…/);
    assert.doesNotMatch(finished.summary, /call read_thread/, 'non-bot Chat dispatch must not tell humans to call read_thread');
    await waitUntil(() => claimsSoFar().length > claimsWhileBusy, 'claiming resumes after the run settles');

    // Sign-out stops the loop at once.
    worker.accountChanged(false);
    await worker.idle();
    const after = claimsSoFar().length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(claimsSoFar().length, after, 'no claims after sign-out');
    assert.equal(worker.getState().status, 'signed_out');
    worker.stop();
  });

  await test('no limit by default: claiming continues while runs are active', async () => {
    let claims = 0;
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async () => {
      claims += 1;
      if (claims <= 3) return { json: { dispatch: dispatchWire({ id: `disp_n${claims}` }) } };
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { json: { dispatch: null } };
    });
    for (const n of [1, 2, 3]) server.always('POST', `/api/v1/code/dispatches/disp_n${n}`, () => ({ json: { ok: true } }));
    const { worker, calls } = makeWorker();
    worker.configure({ settings: { enabled: true }, projects });
    worker.accountChanged(true);
    await waitUntil(() => calls.starts.length === 3 && claims > 3, 'three runs started and still claiming');
    assert.equal(worker.getState().running.length, 3);
    assert.equal(worker.getState().maxRunning, null);
    assert.notEqual(worker.getState().status, 'busy');
    worker.stop();
    await worker.idle();
  });

  await test('a slow authorized Chat start never blocks another launch on the same project', async () => {
    let resolveStart;
    const slow = new Promise(resolve => { resolveStart = resolve; });
    let claims = 0;
    const starts = [];
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async (_req, body) => {
      assert.equal(body.fenced, true);
      assert.ok(body.listener.threadIds.includes('native-run'));
      claims += 1;
      if (claims <= 3) return { json: { dispatch: dispatchWire({ id: 'parallel' + claims, claimAttempt: 1 }) } };
      await new Promise(resolve => setTimeout(resolve, 5));
      return { json: { dispatch: null } };
    });
    for (const n of [1, 2, 3]) server.always('POST', '/api/v1/code/dispatches/parallel' + n, () => ({ json: { ok: true } }));
    const { worker } = makeWorker({ deps: {
      activeThreadIds: () => ['native-run'],
      startRun: async ({ dispatch }) => {
        assert.equal(reports(dispatch.id)[0].status, 'authorize');
        assert.equal(reports(dispatch.id)[0].claimAttempt, 1);
        starts.push(dispatch.id);
        return dispatch.id === 'parallel2' ? slow : { ok: true, threadId: dispatch.id };
      },
    } });
    worker.configure({ settings: { enabled: true }, projects });
    worker.accountChanged(true);
    await waitUntil(() => starts.length === 3 && reports('parallel3').length === 2, 'third run while second is starting');
    assert.equal(worker.getState().running.length, 3);
    resolveStart({ ok: true, threadId: 'parallel2' });
    await waitUntil(() => reports('parallel2').length === 2, 'running report');
    for (const claimAttempt of [undefined, 2]) {
      const stale = await worker.settle({ dispatchId: 'parallel2', claimAttempt, threadId: 'parallel2', outcome: 'failed' });
      assert.equal(stale.skipped, true);
      assert.equal(worker.getState().running.length, 3);
    }
    await worker.settle({ dispatchId: 'parallel2', claimAttempt: 1, threadId: 'parallel2', outcome: 'finished' });
    assert.deepEqual(reports('parallel2').map(r => r.status), ['authorize', 'running', 'finished']);
    assert.ok(reports('parallel2').every(r => r.claimAttempt === 1));
    worker.stop();
    await worker.idle();
  });

  await test('invalid HTTP 200 authorization responses never reach the renderer', async () => {
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    const replies = [{ body: 'not JSON' }, { json: {} }, { json: { ok: false } }, { json: { ok: 'true' } }];
    let i = 0;
    server.always('POST', '/api/v1/code/dispatches/claim', async () => {
      await nextTick();
      return { json: { dispatch: i < replies.length ? dispatchWire({ id: 'bad' + i++, claimAttempt: 1 }) : null } };
    });
    replies.forEach((reply, n) => server.always('POST', '/api/v1/code/dispatches/bad' + n,
      (_req, body) => body.status === 'authorize' ? reply : { json: { ok: true } }));
    const { worker, calls } = makeWorker();
    worker.configure({ settings: { enabled: true, maxRunning: 1 }, projects });
    worker.accountChanged(true);
    await waitUntil(() => reports('bad3').length === 2, 'invalid authorizations rejected');
    assert.equal(calls.starts.length, 0);
  });

  for (const phase of ['generation', 'account', 'renderer']) {
    await test('a pending launch cannot cross an account switch at ' + phase, async () => {
      const original = session.value;
      const other = { token: 'new-session', user: { id: 'other' } };
      const accepted = [];
      let starts = 0;
      server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
      server.on('POST', '/api/v1/code/dispatches/claim', () => ({ json: { dispatch: dispatchWire({ claimAttempt: 1 }) } }));
      server.always('POST', '/api/v1/code/dispatches/claim', async () => { await nextTick(); return { json: { dispatch: null } }; });
      const { worker } = makeWorker({ deps: {
        startRun: async ({ authorized }) => {
          starts++;
          assert.equal(phase, 'renderer');
          session.value = other;
          accepted.push(await authorized());
          return { ok: false };
        },
      } });
      server.always('POST', '/api/v1/code/dispatches/disp_1', (_req, body) => {
        if (body.status === 'authorize') {
          if (phase === 'generation') {
            worker.accountChanged(false);
            worker.accountChanged(true);
          } else if (phase === 'account') session.value = other;
        }
        return { json: { ok: true } };
      });
      try {
        worker.configure({ settings: { enabled: true, maxRunning: 1 }, projects });
        worker.accountChanged(true);
        await waitUntil(() => reports().length && !worker.getState().running.length, 'obsolete launch released');
        assert.equal(starts, Number(phase === 'renderer'));
        assert.deepEqual(accepted, phase === 'renderer' ? [false] : []);
        assert.ok(!reports().some(r => r.status === 'running'));
      } finally {
        worker.stop();
        session.value = original;
      }
    });
  }

  await test('late renderer acceptance restores heartbeat and scoped Stop before releasing capacity', async () => {
    const stops = [];
    let commandId;
    let timedOut = false;
    const requester = createDispatchRendererCommandRequester({
      dispatchRemoteCommand: payload => { commandId = payload.commandId; return 1; },
      completionTimeoutMs: 10,
    });
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.on('POST', '/api/v1/code/dispatches/claim', () => ({ json: { dispatch: dispatchWire({ claimAttempt: 2 }) } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async () => { await nextTick(); return { json: { dispatch: null } }; });
    let beats = 0;
    server.always('POST', '/api/v1/code/dispatches/disp_1', (_req, body) =>
      body.status === 'running' && ++beats > 1
        ? { status: 409, json: durangoErrorBody('Stop now', 'stop_requested') } : { json: { ok: true } });
    const { worker } = makeWorker({ heartbeatMs: 15, deps: {
      startRun: async ({ dispatch, authorized }) => {
        const result = requester.request({ kind: 'runTurn', durangoDispatch: dispatch }, 1000, authorized);
        assert.equal((await requester.claim({ commandId })).ok, true);
        const delivery = await result;
        timedOut = delivery.deliveryUnconfirmed;
        return delivery;
      },
      stopRun: async (...args) => { stops.push(args); return { ok: true }; },
    } });
    worker.configure({ settings: { enabled: true, maxRunning: 1 }, projects });
    worker.accountChanged(true);
    await waitUntil(() => timedOut, 'command completion timed out');
    assert.equal(worker.getState().running.length, 1);
    assert.equal(claimsSoFar().length, 1);
    assert.equal(requester.resolve({ commandId: 'wrong', ok: true, threadId: 'other' }).ok, false);
    assert.equal(requester.resolve({ commandId, ok: true, threadId: 'late' }).ok, true);
    await waitUntil(() => claimsSoFar().length > 1, 'next claim after confirmed stop');
    assert.deepEqual(stops, [['late', 'disp_1']]);
    assert.deepEqual(reports().map(r => [r.status, r.claimAttempt, r.codeThreadId]), [
      ['authorize', 2, undefined], ['running', 2, 'late'], ['running', 2, 'late'], ['cancelled', 2, 'late'],
    ]);
  });

  await test('timeout reconciliation accepts only the persisted run of this attempt', async () => {
    const dispatch = { id: 'd', claimAttempt: 3 };
    for (const [attempt, messageId, recover] of [[2, 'live', false], [3, 'old', false], [3, 'live', true]]) {
      let commandId;
      const requester = createDispatchRendererCommandRequester({
        dispatchRemoteCommand: payload => { commandId = payload.commandId; return 1; },
        completionTimeoutMs: 5,
        readDispatchThread: async id => ({
          id, status: 'running', durangoDispatch: { id: 'd', claimAttempt: attempt, runMessageId: messageId },
          messages: [{ id: 'live', role: 'agent', kind: 'agent-run', status: 'running' }],
        }),
      });
      const result = requester.request({ kind: 'runTurn', durangoDispatch: dispatch }, 500, () => true);
      assert.equal((await requester.claim({ commandId, threadId: 't' })).ok, true);
      const pending = await result;
      await nextTick();
      if (!recover) pending.forget();
      const outcome = await pending.completion;
      assert.equal(outcome.ok, recover);
      if (recover) assert.equal(outcome.threadId, 't');
    }
  });

  await test('a stale claim or ambiguous authorization response cannot reach the renderer', async () => {
    let claims = 0;
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async () => {
      if (++claims <= 2) return { json: { dispatch: dispatchWire({ id: 'stale' + claims, claimAttempt: 5 }) } };
      await new Promise(resolve => setTimeout(resolve, 5));
      return { json: { dispatch: null } };
    });
    server.always('POST', '/api/v1/code/dispatches/stale1', () => ({ status: 409, json: durangoErrorBody('Cancelled.', 'stale_claim') }));
    server.always('POST', '/api/v1/code/dispatches/stale2', (_req, body) => body.status === 'authorize'
      ? { status: 503, json: durangoErrorBody('Unavailable.', 'dispatch_unavailable') } : { json: { ok: true } });
    const { worker, calls } = makeWorker();
    worker.configure({ settings: { enabled: true }, projects });
    worker.accountChanged(true);
    await waitUntil(() => claims > 2 && reports('stale2').length === 2 && !worker.getState().running.length, 'both releases');
    assert.equal(calls.starts.length, 0);
    assert.deepEqual(reports('stale1').map(r => r.status), ['authorize']);
    assert.deepEqual(reports('stale2').map(r => r.status), ['authorize', 'failed']);
    worker.stop();
    await worker.idle();
  });

  await test('claim errors back off exponentially; machine_not_registered re-registers', async () => {
    let claims = 0;
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', () => {
      claims += 1;
      if (claims === 1) return { status: 404, json: durangoErrorBody('Register this machine first.', 'machine_not_registered') };
      if (claims <= 4) return { status: 503, json: durangoErrorBody('Durango is temporarily unavailable.', 'dispatch_unavailable') };
      return { json: { dispatch: null } };
    });
    const { worker, calls } = makeWorker();
    worker.configure({ settings: { enabled: true }, projects });
    worker.accountChanged(true);
    await waitUntil(() => claims >= 6, 'claims after errors');
    const registrations = server.requests.filter((request) => request.path === '/api/v1/code/machines').length;
    assert.equal(registrations, 2, 'registered at start and again after machine_not_registered');
    assert.deepEqual(calls.sleeps.slice(0, 3), [1_000, 2_000, 4_000], 'exponential backoff on 5xx');
    worker.stop();
    await worker.idle();
  });

  await test('unknown or blocked project → failed report with a clear error, nothing starts', async () => {
    let claims = 0;
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async () => {
      claims += 1;
      if (claims === 1) return { json: { dispatch: dispatchWire({ id: 'disp_missing', project: { id: null, name: 'nope', repoId: null } }) } };
      if (claims === 2) return { json: { dispatch: dispatchWire({ id: 'disp_blocked', project: { id: 'p3', name: 'secret', repoId: 'repo_secret' } }) } };
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { json: { dispatch: null } };
    });
    server.always('POST', '/api/v1/code/dispatches/disp_missing', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/disp_blocked', () => ({ json: { ok: true } }));
    const { worker, calls } = makeWorker();
    worker.configure({ settings: { enabled: true, allowedProjectIds: ['p1', 'p2'] }, projects });
    worker.accountChanged(true);
    await waitUntil(() => reports('disp_missing').length && reports('disp_blocked').length, 'failed reports');
    assert.equal(calls.starts.length, 0);
    assert.equal(reports('disp_missing')[0].status, 'failed');
    assert.match(reports('disp_missing')[0].error, /no project matching "nope"/);
    assert.match(reports('disp_blocked')[0].error, /not allowed to run agents from Durango on this Mac/);
    const registration = server.requests.find((request) => request.path === '/api/v1/code/machines');
    assert.deepEqual(registration.body.projects.map((project) => project.id), ['p1', 'p2'], 'only allowlisted projects are advertised');
    worker.stop();
    await worker.idle();
  });

  await test('source checkout: a repo this machine lacks is cloned, added, then run; capability needs no allowlist', async () => {
    assert.ok(canCheckoutDispatch({ project: { repoId: 'repo_new' } }, null, true));
    assert.ok(!canCheckoutDispatch({ project: { repoId: 'repo_new' } }, ['p1'], true), 'an allowlist never grows by itself');
    assert.ok(!canCheckoutDispatch({ project: { name: 'x' } }, null, true), 'nothing to clone without a repo id');
    assert.ok(!canCheckoutDispatch({ project: { repoId: 'r' }, threadId: 't' }, null, true), 'follow-ups need their thread');
    assert.ok(!canCheckoutDispatch({ project: { repoId: 'r' } }, null, false));
    assert.ok(canCheckoutDispatch({ origin: 'api', project: { repoId: 'repo_new' } }, null, true), 'API runs clone with this machine sign-in');
    assert.deepEqual(
      buildMachinePayload({ machineId: 'm', name: 'omarchy', platform: 'linux', projects: [], sourceCheckout: true }).capabilities,
      ['thread-follow-up', 'model-choice', 'project-notes', 'access-modes', 'dispatch-stop', 'persistent-mode', 'thread-access-change', 'live-steer', SOURCE_CHECKOUT_CAPABILITY, API_SOURCE_CHECKOUT_CAPABILITY]
    );
    assert.deepEqual(
      buildMachinePayload({ machineId: 'm', name: 'omarchy', platform: 'linux', projects: [], allowedProjectIds: ['p1'], sourceCheckout: true }).capabilities,
      ['thread-follow-up', 'model-choice', 'project-notes', 'access-modes', 'dispatch-stop', 'persistent-mode', 'thread-access-change', 'live-steer'],
      "'project-notes': Durango pastes no notes into threads started here"
    );

    let claims = 0;
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async () => {
      claims += 1;
      if (claims === 1) return { json: { dispatch: dispatchWire({ id: 'disp_clone', project: { id: null, name: 'durango', repoId: 'repo_durango' } }) } };
      if (claims === 2) return { json: { dispatch: dispatchWire({ id: 'disp_clone_fail', project: { id: null, name: 'broken', repoId: 'repo_broken' } }) } };
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { json: { dispatch: null } };
    });
    server.always('POST', '/api/v1/code/dispatches/disp_clone', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/disp_clone_fail', () => ({ json: { ok: true } }));
    const checkouts = [];
    const { worker, calls } = makeWorker({
      heartbeatMs: 5,
      deps: {
        checkoutProject: async ({ repoId, name }) => {
          checkouts.push({ repoId, name });
          await new Promise((resolve) => setTimeout(resolve, 30)); // a slow clone: heartbeats meanwhile
          if (repoId === 'repo_broken') throw new Error('git clone failed: not found');
          return { id: 'p-new', name, path: '/home/me/Durango/durango', repoId };
        },
      },
    });
    worker.configure({ settings: { enabled: true }, projects });
    worker.accountChanged(true);
    await waitUntil(() => calls.starts.length === 1 && reports('disp_clone').at(-1)?.codeThreadId && reports('disp_clone_fail').some((body) => body.status === 'failed'), 'clone, run, and a failed clone');
    const registration = server.requests.find((request) => request.path === '/api/v1/code/machines');
    assert.ok(registration.body.capabilities.includes(SOURCE_CHECKOUT_CAPABILITY));
    assert.deepEqual(checkouts.map((item) => item.repoId), ['repo_durango', 'repo_broken']);
    assert.equal(calls.starts[0].project.id, 'p-new', 'runs in the new checkout');
    const before = reports('disp_clone').filter((body) => body.status === 'running' && !body.codeThreadId);
    assert.ok(before.length >= 2, 'running heartbeats keep the lease while cloning');
    assert.equal(reports('disp_clone').at(-1).codeThreadId, 'thread-1');
    assert.match(reports('disp_clone_fail').at(-1).error, /Could not check out broken from Durango Source: git clone failed/);
    await waitUntil(
      () => server.requests.filter((request) => request.path === '/api/v1/code/machines').some((request) => request.body.projects.some((project) => project.id === 'p-new')),
      'the checkout is advertised'
    );
    worker.stop();
    await worker.idle();
  });

  await test('an expired checkout can be picked up again here without launching the old attempt', async () => {
    let claims = 0;
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async () => {
      if (++claims <= 2) return { json: { dispatch: dispatchWire({
        id: 'recover', claimAttempt: claims, project: { name: 'new', repoId: 'new' },
      }) } };
      await nextTick();
      return { json: { dispatch: null } };
    });
    server.always('POST', '/api/v1/code/dispatches/recover', (_req, body) => body.claimAttempt === 1
      ? { status: 409, json: durangoErrorBody('Replaced.', 'stale_claim') }
      : { json: { ok: true } });
    let checkouts = 0;
    const { worker, calls } = makeWorker({ deps: {
      checkoutProject: async ({ signal }) => {
        if (++checkouts === 1) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return { id: 'new', name: 'new', repoId: 'new' };
      },
    } });
    worker.configure({ settings: { enabled: true, maxRunning: 1 }, projects });
    worker.accountChanged(true);
    await waitUntil(() => reports('recover').at(-1)?.status === 'running', 'new attempt to start');
    assert.deepEqual(calls.starts.map(start => start.dispatch.claimAttempt), [2]);
    assert.deepEqual(reports('recover').map(body => [body.claimAttempt, body.status]),
      [[1, 'prepare'], [2, 'prepare'], [2, 'authorize'], [2, 'running']]);
    worker.stop();
    await worker.idle();
  });

  await test('a replacement arriving during checkout cleanup takes over without waiting for another lease', async () => {
    let claim = 0;
    let checkoutStarted = false;
    let unwound = false;
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async () => {
      if (claim === 1) await waitUntil(() => checkoutStarted, 'preparing attempt one');
      if (claim >= 2) { await nextTick(); return { json: { dispatch: null } }; }
      return { json: { dispatch: dispatchWire({ claimAttempt: ++claim, project: { name: 'new', repoId: 'new' } }) } };
    });
    server.always('POST', '/api/v1/code/dispatches/disp_1', () => ({ json: { ok: true } }));
    const { worker, calls } = makeWorker({ deps: {
      checkoutProject: async ({ signal }) => {
        if (!checkoutStarted) {
          checkoutStarted = true;
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          await nextTick();
          unwound = true;
          throw new Error('aborted');
        }
        assert.equal(unwound, true);
        return { id: 'new', name: 'new', repoId: 'new' };
      },
    } });
    worker.configure({ settings: { enabled: true, maxRunning: 2 }, projects });
    worker.accountChanged(true);
    await waitUntil(() => reports().at(-1)?.status === 'running', 'replacement launch');
    assert.deepEqual(calls.starts.map(s => s.dispatch.claimAttempt), [2]);
    assert.equal(reports().filter(r => r.status === 'authorize').length, 1);
  });

  await test('source checkout: an allowlist set while cloning means nothing runs', async () => {
    let claims = 0;
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async () => {
      claims += 1;
      if (claims === 1) return { json: { dispatch: dispatchWire({ id: 'disp_revoked', project: { id: null, name: 'durango', repoId: 'repo_durango' } }) } };
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { json: { dispatch: null } };
    });
    server.always('POST', '/api/v1/code/dispatches/disp_revoked', () => ({ json: { ok: true } }));
    let release;
    let worker;
    const made = makeWorker({
      deps: {
        checkoutProject: async ({ name, repoId }) => {
          // Restricted to one project while the clone runs.
          worker.configure({ settings: { enabled: true, allowedProjectIds: ['p1'] }, projects });
          await new Promise((resolve) => (release = resolve));
          return { id: 'p-new', name, path: '/x', repoId };
        },
      },
    });
    worker = made.worker;
    worker.configure({ settings: { enabled: true }, projects });
    worker.accountChanged(true);
    await waitUntil(() => typeof release === 'function', 'clone started');
    release();
    await waitUntil(() => reports('disp_revoked').some((body) => body.status === 'failed'), 'failed report');
    assert.equal(made.calls.starts.length, 0, 'nothing started');
    assert.match(reports('disp_revoked').at(-1).error, /turned off or restricted/);
    worker.stop();
    await worker.idle();
  });

  await test('source checkout module: folder choice, reuse, one clone per repo, CLI version gate', async () => {
    assert.equal(checkoutFolderName('durango', 'r1'), 'durango');
    assert.equal(checkoutFolderName(' my app/../x ', 'r1'), 'my-app-x');
    assert.equal(checkoutFolderName('', 'repo_9'), 'repo_9');
    assert.equal(sourceCheckoutRoot({}, '/home/me'), '/home/me/Durango');
    assert.equal(sourceCheckoutRoot({ DURANGO_CHECKOUT_ROOT: '/srv/code' }, '/home/me'), '/srv/code');
    assert.ok(cliSupportsClone('0.10.0') && cliSupportsClone('1.0.0') && cliSupportsClone('0.10.3'));
    assert.ok(!cliSupportsClone('0.9.9') && !cliSupportsClone('0.8.12') && !cliSupportsClone(null));

    const root = await fs.mkdtemp(path.join(testRoot, 'checkouts-'));
    await fs.mkdir(path.join(root, 'durango'));
    await fs.writeFile(path.join(root, 'durango', 'other.txt'), 'x');
    const links = { [path.join(root, 'durango')]: 'repo_other' };
    assert.equal(
      await chooseCheckoutDir(root, { repoId: 'repo_d', name: 'durango' }, async (dir) => links[dir] ?? null),
      path.join(root, 'durango-repo_d'),
      'a folder holding something else gets the repo id appended'
    );
    links[path.join(root, 'durango')] = 'repo_d';
    assert.equal(await chooseCheckoutDir(root, { repoId: 'repo_d', name: 'durango' }, async (dir) => links[dir] ?? null), path.join(root, 'durango'), 'its own clone is reused');

    const runs = [];
    const added = [];
    const checkout = createSourceCheckout({
      root: () => root,
      prepareCli: async () => {},
      runCli: async (args) => {
        runs.push(args);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { code: 0, json: { ok: true, path: args[2], name: 'site', env: { written: ['.env.local'] } } };
      },
      addProject: async (project) => {
        added.push(project);
        return { id: 'p-site' };
      },
    });
    const [first, second] = await Promise.all([checkout({ repoId: 'repo_site', name: 'site' }), checkout({ repoId: 'repo_site', name: 'site' })]);
    assert.equal(runs.length, 1, 'concurrent requests share one clone');
    assert.deepEqual(runs[0], ['clone', 'repo_site', path.join(root, 'site'), '--json']);
    assert.equal(first, second);
    assert.deepEqual(first, { id: 'p-site', name: 'site', path: path.join(root, 'site'), repoId: 'repo_site', env: { written: ['.env.local'] }, envError: null });
    assert.deepEqual(added, [{ name: 'site', path: path.join(root, 'site') }]);
    await assert.rejects(checkout({ repoId: '../x' }), /repository id is required/);
    await assert.rejects(checkout({ repoId: '--upload-pack=x' }), /repository id is required/, 'never a CLI flag');

    // Cancelling one caller of a shared clone leaves it running for the other.
    let cloneSignal = null;
    let finishClone;
    const shared = createSourceCheckout({
      root: () => root,
      prepareCli: async () => {},
      runCli: async (args, options) => {
        cloneSignal = options.signal;
        await new Promise((resolve) => (finishClone = resolve));
        return { code: 0, json: { ok: true, path: args[2], name: 'mono' } };
      },
      addProject: async () => ({ id: 'p-mono' }),
    });
    const firstCaller = new AbortController();
    const firstRun = shared({ repoId: 'repo_mono', name: 'mono', signal: firstCaller.signal });
    const secondRun = shared({ repoId: 'repo_mono', name: 'mono', signal: new AbortController().signal });
    await waitUntil(() => cloneSignal !== null, 'the shared clone started');
    firstCaller.abort();
    await assert.rejects(firstRun, /cancelled/);
    assert.equal(cloneSignal.aborted, false, 'still wanted by the second caller');
    finishClone();
    assert.equal((await secondRun).id, 'p-mono');
    // The last caller cancelling stops it.
    cloneSignal = null;
    const only = new AbortController();
    const onlyRun = shared({ repoId: 'repo_solo', name: 'solo', signal: only.signal });
    await waitUntil(() => cloneSignal !== null, 'the solo clone started');
    only.abort();
    await assert.rejects(onlyRun, /cancelled/);
    assert.equal(cloneSignal.aborted, true);
    finishClone();

    const failing = createSourceCheckout({
      root: () => root,
      prepareCli: async () => {},
      runCli: async () => ({ code: 1, json: { ok: false, error: 'No Durango Cloud repo nope is visible to this account.' } }),
      cliError: (result, fallback) => result?.json?.error || fallback,
      addProject: async () => ({ id: 'never' }),
    });
    await assert.rejects(failing({ repoId: 'nope' }), /No Durango Cloud repo nope/);

    const reuse = createSourceCheckout({
      root: () => root,
      prepareCli: async () => assert.fail('an existing checkout needs no CLI'),
      runCli: async () => assert.fail('no clone'),
      addProject: async () => assert.fail('no add'),
      existingProject: async (repoId) => (repoId === 'repo_here' ? { id: 'p-here', name: 'here', path: '/x', repoId } : null),
    });
    assert.equal((await reuse({ repoId: 'repo_here' })).id, 'p-here');
  });

  await test('linux password store: tiling compositors ask for the Secret Service', () => {
    assert.equal(linuxPasswordStore({ platform: 'linux', env: { XDG_CURRENT_DESKTOP: 'Hyprland' } }), 'gnome-libsecret');
    assert.equal(linuxPasswordStore({ platform: 'linux', env: {} }), 'gnome-libsecret');
    assert.equal(linuxPasswordStore({ platform: 'linux', env: { XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' } }), null);
    assert.equal(linuxPasswordStore({ platform: 'linux', env: { XDG_CURRENT_DESKTOP: 'KDE' } }), null);
    assert.equal(linuxPasswordStore({ platform: 'linux', argv: ['--password-store=basic'], env: {} }), null);
    assert.equal(linuxPasswordStore({ platform: 'linux', env: { DURANGO_PASSWORD_STORE: 'kwallet6', XDG_CURRENT_DESKTOP: 'sway' } }), 'kwallet6');
    assert.equal(linuxPasswordStore({ platform: 'darwin', env: {} }), null);
  });

  await test('API runs: labelled with the key, follow-ups say "Sent from"', () => {
    assert.equal(dispatchSourceLabel({ origin: 'api', sourceLabel: 'Grok (MCP)' }), 'Grok (MCP) via Durango');
    assert.equal(dispatchSourceLabel({ origin: 'api', sourceLabel: null }), 'the Durango API');
    // A cloud bot's machine task shows as started by that bot (and the bot may settle its thread).
    assert.equal(dispatchSourceLabel({ origin: 'chat', bot: 'Durango' }), 'your bot Durango');
    assert.equal(dispatchSourceLabel({ origin: 'chat', botId: 'bot_123' }), 'your bot');
    assert.equal(dispatchSourceLabel({ origin: 'chat', bot: '  ' }), 'Durango Chat');
    assert.equal(buildDispatchPrompt({ origin: 'api', sourceLabel: 'Grok (MCP)', prompt: 'Fix it', sourceChat: null }), '[Started from Grok (MCP) via Durango]\n\nFix it');
    assert.equal(buildDispatchPrompt({ origin: 'api', sourceLabel: 'Grok (MCP)', threadId: 't1', prompt: 'Add a test', sourceChat: null }), '[Sent from Grok (MCP) via Durango]\n\nAdd a test');
  });

  await test('follow-up without an access mode keeps the thread\'s, capped by this Mac\'s limit', () => {
    assert.equal(capThreadAccessMode('workspace-write', 'full-access'), 'workspace-write');
    assert.equal(capThreadAccessMode('full-access', 'read-only'), 'read-only');
    assert.equal(capThreadAccessMode('read-only', 'full-access'), 'read-only');
    assert.equal(capThreadAccessMode(undefined, 'full-access'), 'read-only', 'unknown thread access = read-only');
  });

  await test('a Chat grant cannot cross an account switch during the claim poll', async () => {
    const before = session.value;
    server.always('POST', '/api/v1/code/dispatches/claim', () => {
      session.value = { token: 'other-session', user: { id: 'user_2' } };
      return { json: { dispatch: dispatchWire({ origin: 'chat', threadId: 't', accessMode: 'full-access', ownerAccessChange: true }) } };
    });
    try {
      await assert.rejects(client.claimDispatch({ machineId: 'm' }), { code: 'account_changed' });
    } finally {
      session.value = before;
    }
  });

  await test('only an exact Chat grant can raise access on the local renderer thread', () => {
    const thread = { projectId: 'p1', accessMode: 'read-only' };
    const threadAccess = { ownerAccessChange: true, projectId: 'p1', ceiling: 'full-access' };
    const grant = { origin: 'chat', followUp: true, requestedAccessMode: 'full-access', threadAccess };
    for (const dispatch of [
      undefined, { ...grant, origin: 'api' }, { ...grant, origin: 'bot' }, { ...grant, botId: 'bot' },
      { ...grant, followUp: false }, { ...grant, threadAccess: undefined },
      { ...grant, requestedAccessMode: 'workspace-write' }, { ...grant, requestedAccessMode: 'auto-edit' },
      ...[{ ceiling: 'workspace-write' }, { projectId: 'p2' }, { ownerAccessChange: false }]
        .map(change => ({ ...grant, threadAccess: { ...threadAccess, ...change } })),
    ]) {
      assert.ok(remoteThreadAccess(thread, 'full-access', dispatch).error);
    }
    const keep = { ...grant, requestedAccessMode: null };
    assert.deepEqual(remoteThreadAccess(thread, 'full-access', keep), { mode: 'read-only', save: false });
    assert.deepEqual(remoteThreadAccess({ ...thread, accessMode: 'full-access' }, 'workspace-write', {
      ...keep, threadAccess: { ...threadAccess, ceiling: 'workspace-write' },
    }), { mode: 'workspace-write', save: false });
    assert.deepEqual(remoteThreadAccess({ ...thread, accessMode: 'full-access' }, 'full-access', grant),
      { mode: 'full-access', save: false });
  });

  await test('stopped Chat thread resumes in place, preserves omitted access and reports the launched selection', async () => {
    const thread = { id: 'stopped', projectId: 'p1', accessMode: 'read-only', agentSessionIds: { codex: 'session' } };
    const queue = [
      { id: 'omit', accessMode: null, prompt: 'full access' },
      { id: 'workspace', accessMode: 'workspace-write', ownerAccessChange: true },
      { id: 'raise', accessMode: 'full-access', ownerAccessChange: true },
      { id: 'same', accessMode: 'full-access', ownerAccessChange: true },
      { id: 'lower', accessMode: 'read-only' },
      { id: 'race', accessMode: 'full-access', ownerAccessChange: true },
      { id: 'denied', accessMode: 'full-access', ownerAccessChange: true },
    ];
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    for (const { id } of queue) server.always('POST', `/api/v1/code/dispatches/${id}`, () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async (_req, body) => {
      assert.equal(body.supportsThreadAccessChange, true);
      await nextTick();
      return { json: { dispatch: queue.length ? dispatchWire({ origin: 'chat', threadId: thread.id, ...queue.shift() }) : null } };
    });
    const settings = { enabled: true, maxRunning: 1, accessMode: 'full-access', allowedProjectIds: ['p1'] };
    const starts = [];
    const writes = [];
    const { worker } = makeWorker({ deps: {
      getThread: async id => id === thread.id ? thread : undefined,
      startRun: async ({ threadId, dispatch, accessMode, threadAccess, authorized }) => {
        starts.push(dispatch.id);
        const result = remoteThreadAccess(thread, accessMode, {
          origin: dispatch.origin, followUp: true, requestedAccessMode: dispatch.accessMode, threadAccess,
        });
        if (result.error) return { ok: false, error: result.error };
        if (dispatch.id === 'race') worker.configure({ settings: { ...settings, accessMode: 'workspace-write' }, projects });
        const claimed = await claimRemoteThreadStart(authorized, () => {
          if (result.save) {
            thread.accessMode = result.mode;
            writes.push(result.mode);
          }
        });
        if (!claimed) return { ok: false, error: 'Policy changed' };
        return { ok: true, threadId, modelId: 'codex:test', reasoningEffort: 'high', accessMode: result.mode };
      },
    } });
    worker.configure({ settings, projects });
    worker.accountChanged(true);
    for (const [id, expected] of [['omit', 'read-only'], ['workspace', 'workspace-write'], ['raise', 'full-access'],
      ['same', 'full-access'], ['lower', 'read-only']]) {
      await waitUntil(() => reports(id).length, id);
      assert.equal(reports(id)[0].status, 'running', JSON.stringify(reports(id)));
      assert.equal(reports(id)[0].codeThreadId, thread.id);
      assert.equal(reports(id)[0].effective.accessMode, expected);
      assert.equal(thread.agentSessionIds.codex, 'session');
      await worker.settle({ dispatchId: id, threadId: thread.id, outcome: 'finished', summary: 'Done' });
    }
    await waitUntil(() => reports('denied').length, 'policy denial');
    assert.equal(reports('race')[0].status, 'failed');
    assert.equal(reports('denied')[0].status, 'failed');
    assert.match(reports('denied')[0].error, /allows at most workspace-write/);
    assert.equal(reports('denied')[0].effective, undefined);
    assert.ok(!starts.includes('denied'));
    assert.deepEqual(writes, ['workspace-write', 'full-access', 'read-only']);
  });

  await test('follow-up project: the thread must be here and its project allowlisted', () => {
    assert.match(resolveFollowUpProject({}, undefined, projects, null).error, /not on this Mac/);
    assert.equal(resolveFollowUpProject({}, 'p2', projects, ['p1', 'p2']).project.id, 'p2');
    assert.match(resolveFollowUpProject({}, 'p3', projects, ['p1']).error, /"secret" is not allowed/);
    assert.deepEqual(resolveFollowUpProject({}, null, projects, null), { ok: true, project: null }, 'a thread without a project, all projects allowed');
    assert.match(resolveFollowUpProject({}, null, projects, ['p1']).error, /This thread is not allowed/);
  });

  await test('follow-up dispatch continues its thread with the thread\'s model; a missing thread fails', async () => {
    let claims = 0;
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async () => {
      claims += 1;
      if (claims === 1) return { json: { dispatch: dispatchWire({ id: 'disp_follow', origin: 'api', sourceLabel: 'Grok (MCP)', threadId: 'thread-7', taskId: null, sourceChat: null, project: {}, accessMode: 'ask', prompt: 'Now add tests' }) } };
      if (claims === 2) return { json: { dispatch: dispatchWire({ id: 'disp_gone', origin: 'api', threadId: 'thread-gone', taskId: null, sourceChat: null, project: {} }) } };
      if (claims === 3) return { json: { dispatch: dispatchWire({ id: 'disp_keep', origin: 'api', threadId: 'thread-7', taskId: null, sourceChat: null, project: {}, accessMode: null, prompt: 'Keep going' }) } };
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { json: { dispatch: null } };
    });
    server.always('POST', '/api/v1/code/dispatches/disp_follow', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/disp_gone', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/disp_keep', () => ({ json: { ok: true } }));
    const { worker, calls } = makeWorker({
      startResult: { ok: true, threadId: 'thread-7' },
      deps: { getThread: async (threadId) => (threadId === 'thread-7' ? { projectId: 'p1', accessMode: 'workspace-write' } : undefined) },
    });
    worker.configure({ settings: { enabled: true, accessMode: 'full-access', modelId: 'claude:claude-fable-5-1' }, projects });
    worker.accountChanged(true);
    await waitUntil(() => reports('disp_follow').length && reports('disp_gone').length && reports('disp_keep').length, 'follow-up reports');
    assert.equal(calls.starts.length, 2);
    assert.equal(calls.starts[1].accessMode, 'workspace-write', 'no access mode: the thread keeps its own');
    assert.equal(calls.starts[0].threadId, 'thread-7');
    assert.equal(calls.starts[0].project.id, 'p1');
    assert.equal(calls.starts[0].modelId, null, 'keeps the thread\'s model instead of the default for new runs');
    assert.equal(calls.starts[0].accessMode, 'read-only', 'ask runs read-only');
    assert.match(calls.starts[0].prompt, /^\[Sent from Grok \(MCP\) via Durango\]\n\nNow add tests$/);
    assert.deepEqual(reports('disp_follow')[0], { status: 'running', codeThreadId: 'thread-7', machineId: 'device-uuid-1' });
    assert.equal(reports('disp_gone')[0].status, 'failed');
    assert.match(reports('disp_gone')[0].error, /not on this Mac/);
    worker.stop();
    await worker.idle();
  });

  await test('a bot follow-up the thread took as the reply to its "Needs you" request reports finished at once, never "already running a turn"', async () => {
    let claims = 0;
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async () => {
      claims += 1;
      if (claims === 1) return { json: { dispatch: dispatchWire({ id: 'disp_answer', origin: 'bot', threadId: 'thread-asc', taskId: null, sourceChat: null, project: {}, prompt: 'The person says they are signed in.' }) } };
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { json: { dispatch: null } };
    });
    server.always('POST', '/api/v1/code/dispatches/disp_answer', () => ({ json: { ok: true } }));
    const { worker, calls } = makeWorker({
      startResult: { ok: true, threadId: 'thread-asc', answeredRequest: 'ua_asc' },
      deps: { getThread: async (threadId) => (threadId === 'thread-asc' ? { projectId: 'p1', accessMode: 'full-access' } : undefined) },
    });
    worker.configure({ settings: { enabled: true, accessMode: 'full-access' }, projects });
    worker.accountChanged(true);
    await waitUntil(() => reports('disp_answer').length, 'the answer report');
    assert.equal(calls.starts.length, 1);
    const [report] = reports('disp_answer');
    assert.equal(report.status, 'finished', 'one report, finished: no running heartbeat for a turn it never started');
    assert.equal(report.codeThreadId, 'thread-asc');
    assert.equal(report.summary, answeredRequestSummary('ua_asc'));
    await nextTick();
    assert.equal(reports('disp_answer').length, 1);
    worker.stop();
    await worker.idle();
  });

  const MODELS = [
    { id: 'claude:claude-haiku-5-5', label: 'Haiku 5.5', slug: 'claude-haiku-5-5', provider: 'Claude', efforts: ['low', 'medium', 'high'], available: true },
    { id: 'codex:gpt-6-luna', label: 'GPT-6 Luna', slug: 'gpt-6-luna', provider: 'Codex', efforts: ['low', 'max'], available: true },
    { id: 'grok:grok-4.7', label: 'Grok 4.7', slug: 'grok-4.7', provider: 'Grok', efforts: ['low'], available: false, unavailableReason: 'Install or authenticate grok on PATH.' },
  ];

  await test('models: registration lists available ones; a requested model resolves by id, slug or label', () => {
    assert.deepEqual(registeredModels(MODELS), [
      { id: 'claude:claude-haiku-5-5', label: 'Haiku 5.5', provider: 'Claude', efforts: ['low', 'medium', 'high'] },
      { id: 'codex:gpt-6-luna', label: 'GPT-6 Luna', provider: 'Codex', efforts: ['low', 'max'] },
    ]);
    assert.deepEqual(buildMachinePayload({ machineId: 'm', name: 'omarchy', platform: 'linux', projects: [], models: MODELS }).models.map((model) => model.id), ['claude:claude-haiku-5-5', 'codex:gpt-6-luna']);
    assert.equal(resolveDispatchModel('claude:claude-haiku-5-5', MODELS).model.id, 'claude:claude-haiku-5-5');
    assert.equal(resolveDispatchModel('claude-haiku-5-5', MODELS).model.id, 'claude:claude-haiku-5-5', 'slug');
    assert.equal(resolveDispatchModel('haiku 5.5', MODELS).model.id, 'claude:claude-haiku-5-5', 'label, any case');
    assert.deepEqual(resolveDispatchModel(null, MODELS), { ok: true, model: null });
    const unknown = resolveDispatchModel('claude:claude-haiku-9', MODELS, 'omarchy');
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /omarchy has no model "claude:claude-haiku-9". Models there: claude:claude-haiku-5-5, codex:gpt-6-luna\./);
    assert.match(resolveDispatchModel('grok:grok-4.7', MODELS, 'omarchy').error, /Grok 4.7 isn't available on omarchy. Install or authenticate grok/);
    // Ids are never cut; leaving models out marks the list partial.
    const long = { id: `opencode:${'x'.repeat(130)}`, label: 'Long', provider: 'OpenCode', efforts: [], available: true };
    assert.deepEqual(registeredModels([MODELS[0], long]).map((model) => model.id), ['claude:claude-haiku-5-5']);
    assert.equal(buildMachinePayload({ machineId: 'm', name: 'x', platform: 'linux', projects: [], models: [MODELS[0], long] }).modelsTruncated, true);
    assert.equal(buildMachinePayload({ machineId: 'm', name: 'x', platform: 'linux', projects: [], models: MODELS }).modelsTruncated, undefined, 'unavailable ones are not "left out"');
    assert.equal(dispatchEffort('HIGH', MODELS[0]), 'high');
    assert.equal(dispatchEffort('HIGH', null), 'high');
    assert.equal(dispatchEffort('', MODELS[0]), null);
  });

  await test('a settings request cannot outlive sign-out during thread lookup', async () => {
    let updates = 0;
    const { worker } = makeWorker({ deps: {
      client: {
        registerMachine: async () => ({ settingsOnlyClaims: true }),
        claimDispatch: async () => ({ dispatch: { id: 'stale', threadId: 't', settingsOnly: true, persistent: true } }),
      },
      getThread: async () => {
        worker.accountChanged(false);
        return { projectId: 'p1' };
      },
      setPersistence: async () => { updates++; },
    } });
    worker.configure({ settings: { enabled: true }, projects });
    worker.accountChanged(true);
    await worker.idle();
    assert.equal(worker.getState().signedIn, false);
    assert.equal(updates, 0);
    assert.equal(worker.getState().running.length, 0);
    worker.stop();
  });

  await test('persistence reaches Codex, keeps omitted effort, clears on false and toggles without a turn', async () => {
    const model = { id: 'codex:fixture', slug: 'fixture', providerId: 'codex', reasoningEfforts: ['medium', 'high', 'persistent'] };
    const thread = { modelId: model.id, codexReasoningEffort: 'high' };
    const queue = [
      { id: 'on', persistent: true, reasoningEffort: 'high' },
      { id: 'keep', threadId: 't' },
      { id: 'off', threadId: 't', persistent: false },
      { id: 'toggle', threadId: 't', persistent: true, settingsOnly: true, prompt: '' },
      { id: 'step', threadId: 't', liveDispatchId: 'off', persistent: false, settingsOnly: true, applyNow: true, prompt: '' },
      { id: 'blocked', threadId: 'secret', persistent: false, settingsOnly: true, prompt: '' },
    ];
    const launches = [];
    const toggles = [];
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true, settingsOnlyClaims: true } }));
    for (const { id } of queue) server.always('POST', `/api/v1/code/dispatches/${id}`, () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async (_req, body) => {
      assert.equal(body.supportsPersistence, true);
      if (body.settingsOnly && queue.length && !queue[0].settingsOnly) {
        await new Promise(resolve => setTimeout(resolve, 5));
        return { json: { dispatch: null } };
      }
      if (queue[0]?.id === 'toggle') {
        assert.equal(body.settingsOnly, true);
        assert.equal(body.listener.inFlight, 1);
        assert.equal(body.listener.maxRunning, 1);
        assert.equal(body.fenced, true);
      }
      await new Promise(resolve => setTimeout(resolve, 5));
      return { json: { dispatch: queue.length ? dispatchWire(queue.shift()) : null } };
    });
    const select = (persistent, reasoningEffort) => {
      Object.assign(thread, remoteAgentSettingsPatch(thread, model, { persistent, reasoningEffort }));
      return { ok: true, threadId: 't', modelId: model.id, reasoningEffort: codexReasoningEffortForModel(model, thread.codexReasoningEffort) };
    };
    const { worker } = makeWorker({ deps: {
      getThread: async id => ({ projectId: id === 'secret' ? 'p3' : 'p1', accessMode: 'full-access' }),
      startRun: async ({ dispatch, threadId, reasoningEffort, accessMode }) => {
        const result = select(dispatch.persistent, reasoningEffort);
        launches.push([threadId, result.reasoningEffort]);
        return { ...result, accessMode };
      },
      setPersistence: async (id, persistent, applyNow, ceiling, liveDispatchId, authorized) => {
        assert.equal(await authorized(), true);
        if (applyNow) assert.equal(liveDispatchId, 'off');
        toggles.push([id, persistent, ceiling]);
        return { ...select(persistent), appliedToTurn: applyNow };
      },
    } });
    worker.configure({ settings: { enabled: true, allowedProjectIds: ['p1'], maxRunning: 1 }, projects });
    worker.accountChanged(true);
    for (const id of ['on', 'keep', 'off']) {
      await waitUntil(() => reports(id).length, id);
      assert.equal(reports(id)[0].effective.persistent, id !== 'off');
      assert.equal(reports(id)[0].effective.accessMode, 'read-only');
      if (id === 'off') await waitUntil(() => reports('step').length, 'settings while busy');
      await worker.settle({ dispatchId: id, threadId: 't', outcome: 'finished', summary: 'Done' });
    }
    await waitUntil(() => reports('blocked').length, 'denied toggle');
    assert.deepEqual(launches, [[null, 'persistent'], ['t', 'persistent'], ['t', 'medium']]);
    assert.deepEqual(toggles, [['t', true, 'read-only'], ['t', false, 'read-only']]);
    assert.equal(reports('toggle')[0].effective.appliedToTurn, false);
    assert.equal(reports('step')[0].effective.appliedToTurn, true);
    assert.equal(reports('step')[0].effective.persistent, false);
    assert.equal(reports('toggle')[0].status, 'finished');
    assert.equal(reports('toggle')[0].effective.persistent, true);
    assert.equal(reports('blocked')[0].status, 'failed');
    assert.deepEqual(remoteAgentSettingsPatch({ codexReasoningEffort: 'high' }, model, { persistent: false }), {});
    assert.deepEqual(remoteAgentSettingsPatch(thread, { ...model, reasoningEfforts: ['high'] }, { persistent: true }), {});
    worker.stop();
    await worker.idle();
  });

  await test('a dispatch runs the model and effort it named; an unknown model fails without starting', async () => {
    let claims = 0;
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async () => {
      claims += 1;
      if (claims === 1) return { json: { dispatch: dispatchWire({ id: 'disp_model', origin: 'api', modelId: 'Haiku 5.5', reasoningEffort: 'High' }) } };
      if (claims === 2) return { json: { dispatch: dispatchWire({ id: 'disp_nomodel', origin: 'api', modelId: 'claude:claude-haiku-9' }) } };
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { json: { dispatch: null } };
    });
    server.always('POST', '/api/v1/code/dispatches/disp_model', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/disp_nomodel', () => ({ json: { ok: true } }));
    const { worker, calls } = makeWorker({ deps: { listModels: async () => MODELS } });
    worker.configure({ settings: { enabled: true, accessMode: 'full-access', modelId: 'claude:gone' }, projects });
    worker.accountChanged(true);
    await waitUntil(() => reports('disp_model').length && reports('disp_nomodel').length, 'model reports');
    const registration = server.requests.find((request) => request.path === '/api/v1/code/machines');
    assert.deepEqual(registration.body.models, registeredModels(MODELS), 'registers its models');
    assert.equal(calls.starts.length, 1);
    assert.equal(calls.starts[0].modelId, 'claude:claude-haiku-5-5', 'resolved to the exact id');
    assert.equal(calls.starts[0].reasoningEffort, 'high');
    assert.equal(reports('disp_nomodel')[0].status, 'failed');
    assert.match(reports('disp_nomodel')[0].error, /Test Mac has no model "claude:claude-haiku-9"/);
    worker.stop();
    await worker.idle();
  });

  await test('Chat cannot launch a different model whose label matches a retired ID', async () => {
    const id = 'disp_retired';
    let claimed = false;
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async () => {
      if (claimed) return { json: { dispatch: null } };
      claimed = true;
      return { json: { dispatch: dispatchWire({ id, origin: 'chat', modelId: 'codex:retired' }) } };
    });
    server.always('POST', '/api/v1/code/dispatches/' + id, () => ({ json: { ok: true } }));
    const { worker, calls } = makeWorker({ deps: { listModels: async () => [{ ...MODELS[1], label: 'codex:retired' }] } });
    worker.configure({ settings: { enabled: true }, projects });
    worker.accountChanged(true);
    await waitUntil(() => reports(id).length, 'stale Chat model');
    worker.stop();
    await worker.idle();
    assert.equal(calls.starts.length, 0);
    assert.equal(reports(id)[0].status, 'failed');
    assert.match(reports(id)[0].error, /codex:retired.*codex:gpt-6-luna/);
  });

  await test('renderer start failure → failed; heartbeat 409 (cancelled in chat) stops the run', async () => {
    // Start failure.
    {
      let claims = 0;
      server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
      server.always('POST', '/api/v1/code/dispatches/claim', async () => {
        claims += 1;
        if (claims === 1) return { json: { dispatch: dispatchWire({ id: 'disp_nostart' }) } };
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { json: { dispatch: null } };
      });
      server.always('POST', '/api/v1/code/dispatches/disp_nostart', () => ({ json: { ok: true } }));
      const { worker } = makeWorker({ startResult: { ok: false, error: 'Project not found on this machine.' } });
      worker.configure({ settings: { enabled: true }, projects });
      worker.accountChanged(true);
      await waitUntil(() => reports('disp_nostart').length, 'start failure report');
      assert.deepEqual(reports('disp_nostart')[0], { status: 'failed', error: 'Project not found on this machine.', machineId: 'device-uuid-1' });
      worker.stop();
      await worker.idle();
    }
    server.reset();
    // Cancelled from chat: the heartbeat gets 409 invalid_transition.
    {
      let claims = 0;
      let heartbeats = 0;
      server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
      server.always('POST', '/api/v1/code/dispatches/claim', async () => {
        claims += 1;
        if (claims === 1) return { json: { dispatch: dispatchWire({ id: 'disp_cancel' }) } };
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { json: { dispatch: null } };
      });
      server.always('POST', '/api/v1/code/dispatches/disp_cancel', () => {
        heartbeats += 1;
        if (heartbeats === 1) return { json: { ok: true } };
        return { status: 409, json: durangoErrorBody('Dispatch is already cancelled.', 'invalid_transition') };
      });
      const { worker, calls } = makeWorker({ heartbeatMs: 20 });
      worker.configure({ settings: { enabled: true }, projects });
      worker.accountChanged(true);
      await waitUntil(() => calls.stops.length === 1, 'stop after cancel');
      assert.equal(calls.stops[0], 'thread-1');
      assert.equal(reports('disp_cancel').filter((report) => report.status === 'running').length >= 2, true, 'running is re-posted as the heartbeat');
      assert.equal(worker.getState().running.length, 0);
      const settled = await worker.settle({ dispatchId: 'disp_cancel', threadId: 'thread-1', outcome: 'failed', error: 'Stopped' });
      assert.equal(settled.skipped, true, 'no final report for a run cancelled from chat');
      worker.stop();
      await worker.idle();
    }
  });

  await test('chat stop retries a refused command, waits for native interruption and acknowledges just that dispatch', async () => {
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.on('POST', '/api/v1/code/dispatches/claim', () => ({ json: { dispatch: dispatchWire({ id: 'scope' }) } }));
    server.always('POST', '/api/v1/code/dispatches/claim', () => ({ json: { dispatch: null } }));
    let acknowledgements = 0;
    server.always('POST', '/api/v1/code/dispatches/scope', (_req, body) => {
      if (body.status === 'running') return { status: 409, json: durangoErrorBody('Stop this dispatch.', 'stop_requested') };
      if (++acknowledgements === 1) return { status: 503, json: durangoErrorBody('Offline', 'offline') };
      return { json: { ok: true } };
    });
    let confirm;
    const stopped = new Promise((resolve) => { confirm = resolve; });
    const attempts = [];
    const { worker } = makeWorker({ heartbeatMs: 10, deps: {
      reportRetryDelaysMs: [],
      stopRun: async (threadId, dispatchId) => {
        attempts.push([threadId, dispatchId]);
        if (attempts.length === 1) return { ok: false };
        await stopped;
        return { ok: true };
      },
    } });
    worker.configure({ settings: { enabled: true }, projects });
    worker.accountChanged(true);
    await waitUntil(() => attempts.length === 2, 'retried scoped stop');
    assert.deepEqual(attempts, [['thread-1', 'scope'], ['thread-1', 'scope']]);
    assert.equal((await worker.settle({ dispatchId: 'scope', threadId: 'thread-1', outcome: 'cancelled' })).retry, true);
    assert.ok(reports('scope').every((r) => r.status === 'running'));
    confirm();
    await waitUntil(() => worker.getState().running.length === 0, 'acknowledged');
    assert.equal(attempts.length, 2, 'retry delivery without interrupting again');
    const ack = { status: 'cancelled', machineId: 'device-uuid-1', codeThreadId: 'thread-1' };
    assert.deepEqual(reports('scope').filter((r) => r.status !== 'running'), [ack, ack]);
  });

  await test('chat stop during clone aborts checkout and acknowledges without starting the agent', async () => {
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.on('POST', '/api/v1/code/dispatches/claim', () => ({ json: { dispatch: dispatchWire({
      id: 'clone_stop', project: { name: 'new', repoId: 'new' },
    }) } }));
    server.always('POST', '/api/v1/code/dispatches/claim', () => ({ json: { dispatch: null } }));
    server.always('POST', '/api/v1/code/dispatches/clone_stop', (_req, body) => body.status === 'running'
      ? { status: 409, json: durangoErrorBody('Stop this dispatch.', 'stop_requested') }
      : { json: { ok: true } });
    let aborted = false;
    const { worker, calls } = makeWorker({ deps: {
      checkoutProject: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      })),
    } });
    worker.configure({ settings: { enabled: true }, projects });
    worker.accountChanged(true);
    await waitUntil(() => reports('clone_stop').some((r) => r.status === 'cancelled'), 'clone cancelled');
    assert.ok(aborted);
    assert.equal(calls.starts.length, 0);
    assert.equal(calls.stops.length, 0);
  });

  await test('settle for a dispatch from a previous app session still reports', async () => {
    server.always('POST', '/api/v1/code/dispatches/disp_old', () => ({ json: { ok: true } }));
    const { worker } = makeWorker();
    const result = await worker.settle({ dispatchId: 'disp_old', threadId: 't9', outcome: 'failed', error: 'Durango Code quit before the agent finished.' });
    assert.equal(result.ok, true);
    await worker.settle({ dispatchId: 'disp_old', claimAttempt: 3, threadId: 't9', outcome: 'finished' });
    assert.equal(reports('disp_old')[1].claimAttempt, 3);
    assert.deepEqual(reports('disp_old')[0], { status: 'failed', codeThreadId: 't9', error: 'Durango Code quit before the agent finished.', machineId: 'device-uuid-1' });
  });

  await test('settle: a waiting turn and each later report of the same dispatch go out with their sequence numbers', async () => {
    server.always('POST', '/api/v1/code/dispatches/disp_bg', () => ({ json: { ok: true } }));
    const { worker } = makeWorker();
    await worker.settle({ dispatchId: 'disp_bg', threadId: 't3', outcome: 'finished', summary: 'Watching.', waiting: ['background command: deploy'], seq: 1 });
    await worker.settle({ dispatchId: 'disp_bg', threadId: 't3', outcome: 'finished', summary: 'Deployed.', seq: 4 });
    assert.deepEqual(reports('disp_bg'), [
      { status: 'finished', codeThreadId: 't3', summary: 'Watching.', waiting: ['background command: deploy'], reportSeq: 1, machineId: 'device-uuid-1' },
      { status: 'finished', codeThreadId: 't3', summary: 'Deployed.', reportSeq: 4, machineId: 'device-uuid-1' },
    ]);
  });

  await test('settle: Durango unreachable through every retry → retry later; a 4xx is final', async () => {
    server.always('POST', '/api/v1/code/dispatches/disp_down', () => ({ status: 503, json: durangoErrorBody('Down.', 'dispatch_unavailable') }));
    server.always('POST', '/api/v1/code/dispatches/disp_gone', () => ({ status: 404, json: durangoErrorBody('Dispatch not found.', 'dispatch_not_found') }));
    const { worker } = makeWorker();
    const down = await worker.settle({ dispatchId: 'disp_down', threadId: 't4', outcome: 'finished', summary: 'Done.', seq: 2 });
    assert.equal(down.ok, false);
    assert.equal(down.retry, true);
    const gone = await worker.settle({ dispatchId: 'disp_gone', threadId: 't5', outcome: 'finished', summary: 'Done.', seq: 2 });
    assert.equal(gone.ok, false);
    assert.equal(gone.retry, undefined);
  });

  await test('suspend pauses polling; resume restarts it', async () => {
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { json: { dispatch: null } };
    });
    const { worker } = makeWorker();
    worker.configure({ settings: { enabled: true }, projects });
    worker.accountChanged(true);
    await waitUntil(() => claimsSoFar().length > 0, 'first claim');
    worker.suspend();
    await worker.idle();
    assert.equal(worker.getState().status, 'paused');
    const paused = claimsSoFar().length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(claimsSoFar().length, paused);
    worker.resume();
    await waitUntil(() => claimsSoFar().length > paused, 'claims after resume');
    worker.stop();
    await worker.idle();
  });

  await test('client: claim normalizes the Dispatch type and maps errors', async () => {
    server.on('POST', '/api/v1/code/dispatches/claim', () => ({
      json: { dispatch: { id: 'd', prompt: 'p', project: { id: null, name: 'x', repoId: null }, modelId: '', accessMode: 'weird', sourceChat: null, createdAt: 'now' } },
    }));
    const { dispatch } = await client.claimDispatch({ machineId: 'm' });
    assert.deepEqual(dispatch, { id: 'd', origin: 'chat', prompt: 'p', project: { id: null, name: 'x', repoId: null }, modelId: null, reasoningEffort: null, accessMode: 'read-only', sourceChat: null, threadId: null, sourceLabel: null, bot: null, botId: null, createdAt: 'now' });
    server.on('POST', '/api/v1/code/dispatches/claim', () => ({
      json: { dispatch: { id: 'd_null', prompt: 'p', project: { id: null, name: 'x', repoId: null }, modelId: '', accessMode: null, sourceChat: null, createdAt: 'now' } },
    }));
    const { dispatch: nullAccess } = await client.claimDispatch({ machineId: 'm' });
    assert.equal(nullAccess.accessMode, null, 'explicit null accessMode stays null for follow-ups');
    server.on('POST', '/api/v1/code/dispatches/claim', () => ({
      json: { dispatch: { id: 'd2', origin: 'api', prompt: 'more', project: {}, threadId: 'thread-9', sourceLabel: 'Grok (MCP)' } },
    }));
    const { dispatch: followUp } = await client.claimDispatch({ machineId: 'm' });
    assert.equal(followUp.origin, 'api');
    assert.equal(followUp.threadId, 'thread-9');
    assert.equal(followUp.sourceLabel, 'Grok (MCP)');
    server.on('POST', '/api/v1/code/dispatches/claim', () => ({
      json: { dispatch: { id: 'd3', prompt: 'fix', project: { name: 'x' }, bot: 'durango-code', botId: 'bot_code_1' } },
    }));
    const { dispatch: botDispatch } = await client.claimDispatch({ machineId: 'm' });
    assert.equal(botDispatch.bot, 'durango-code', "a cloud bot's task names its bot");
    assert.equal(botDispatch.botId, 'bot_code_1', "a cloud bot's task carries its bot id");
    for (const mode of ['read-only', 'workspace-write', 'full-access', 'ask', 'auto-edit']) {
      server.on('POST', '/api/v1/code/dispatches/claim', () => ({
        json: { dispatch: { id: `d_${mode}`, prompt: 'p', project: { name: 'x' }, accessMode: mode } },
      }));
      const { dispatch: canonical } = await client.claimDispatch({ machineId: 'm' });
      assert.equal(canonical.accessMode, mode, `preserves wire accessMode ${mode}`);
    }
    server.on('POST', '/api/v1/code/dispatches/x', () => ({ status: 409, json: durangoErrorBody('Another machine claimed this dispatch.', 'claimed_elsewhere') }));
    await assert.rejects(client.reportDispatch('x', { status: 'running' }), (error) => error instanceof DurangoError && error.status === 409 && error.apiCode === 'claimed_elsewhere');
  });

  // ======================================================================================
  // Renderer: when a dispatched thread counts as settled
  // ======================================================================================

  // The store keeps the transcript apart from the thread's shell.
  const outcomeOf = (thread) => durangoDispatchOutcome(thread, thread.messages);

  await test('renderer outcome: finished summary, error, stop, restart, still running', () => {
    const dispatch = { id: 'd1', sourceUrl: null, startedAt: '2026-10-13T00:00:00.000Z' };
    const run = (fields) => ({ id: 'm', role: 'agent', kind: 'agent-run', content: '', ts: 'x', ...fields });
    assert.equal(outcomeOf({ status: 'running', messages: [run({ status: 'running' })], durangoDispatch: dispatch }), null);
    assert.equal(outcomeOf({ status: 'idle', messages: [], durangoDispatch: dispatch }), null, 'not started yet');
    assert.deepEqual(outcomeOf({ status: 'done', messages: [run({ status: 'done', content: 'Fixed it.' })], durangoDispatch: dispatch }), { outcome: 'finished', summary: 'Fixed it.', seq: 2 });
    assert.deepEqual(outcomeOf({ status: 'error', messages: [run({ status: 'error', error: 'claude exited with code 1.' })], durangoDispatch: dispatch }), { outcome: 'failed', error: 'claude exited with code 1.', seq: 2 });
    assert.deepEqual(outcomeOf({ status: 'idle', messages: [run({ status: 'stopped' })], durangoDispatch: dispatch }), { outcome: 'cancelled', seq: 2 });
    assert.match(outcomeOf({ status: 'idle', messages: [run({ status: 'stopped', statusText: 'Interrupted by app restart.' })], durangoDispatch: dispatch }).error, /quit before/);
    assert.equal(outcomeOf({ status: 'done', messages: [run({ status: 'done' })], durangoDispatch: { ...dispatch, reportedAt: 'x' } }), null, 'reported once');
    // A follow-up counts its own run, not the thread's earlier ones.
    const followUp = { ...dispatch, runOffset: 1 };
    assert.equal(outcomeOf({ status: 'idle', messages: [run({ status: 'done', content: 'Old.' })], durangoDispatch: followUp }), null, 'its run has not started');
    assert.deepEqual(
      outcomeOf({ status: 'done', messages: [run({ status: 'done', content: 'Old.' }), run({ status: 'done', content: 'Tests added.' })], durangoDispatch: followUp }),
      { outcome: 'finished', summary: 'Tests added.', seq: 4 }
    );
    assert.equal(outcomeOf({ status: 'done', messages: [run({ status: 'done' })], durangoDispatch: { ...dispatch, reportedAt: 'x', reportedSeq: 2 } }), null, 'reported');
    assert.equal(RENDERER_DISPATCH_SUMMARY_MAX_CHARS, 4_000);
    assert.equal(BOT_TASK_SUMMARY_MAX_CHARS, 9_000);
    const summary = dispatchSummaryText('START ' + 'a'.repeat(100) + ' THE END', 20);
    assert.equal(summary.length, 20);
    assert.ok(summary.startsWith('START ') && summary.endsWith('THE END') && summary.includes('…'), 'keeps opening and closing, trims middle');
    const multiline = [
      'Shipped chg_abc123 and deployed convex-prod + andromedus.',
      ...Array.from({ length: 120 }, (_, i) => `Detail line ${i}: ${'x'.repeat(50)}`),
      'Verified live on durango.sh.\nChange: chg_abc123 https://durango.sh/c/chg_abc123',
    ].join('\n');
    const trimmed = clipMiddle(multiline, 1_000);
    assert.ok(trimmed.length <= 1_000);
    assert.ok(trimmed.startsWith('Shipped chg_abc123 and deployed convex-prod + andromedus.'));
    assert.ok(trimmed.endsWith('Verified live on durango.sh.\nChange: chg_abc123 https://durango.sh/c/chg_abc123'));
    assert.match(trimmed, /\n\n…\[middle trimmed: [\d,]+ chars omitted\]…\n\n/);
    const trimmedWithThread = clipMiddle(multiline, 1_000, { threadId: 'cbb36805-9f56-4cfd-b81b-f7d27137e65b' });
    assert.ok(trimmedWithThread.length <= 1_000);
    assert.match(
      trimmedWithThread,
      /\n\n…\[middle trimmed: [\d,]+ chars omitted — full report is in thread cbb36805-9f56-4cfd-b81b-f7d27137e65b; call read_thread to read it in full\]…\n\n/
    );
    assert.equal(clipMiddle('short', 100), 'short');
    assert.equal(clipMiddle('   ', 100), '');
    assert.equal(clipMiddle('abc', 1), '…');
    assert.equal(clipMiddle('abc', 2), 'a…');
    assert.equal(clipMiddle('abc', 0), '');
    assert.equal(clipMiddle('START ' + 'a'.repeat(100) + ' THE END', 20), 'START aaaaaa…THE END');
    // Never splits UTF-16 surrogate pairs (e.g. emojis) at clip boundaries.
    const emojis = '🚀'.repeat(3_000);
    for (const limit of [2, 3, 20, 119, 120, 4_001]) {
      const clipped = clipMiddle(emojis, limit);
      assert.ok(clipped.length <= limit, `emoji clip <= ${limit}`);
      assert.equal(clipped.isWellFormed(), true, `emoji clip well-formed at limit ${limit}`);
      const clippedWithThread = clipMiddle(emojis, limit, { threadId: 'cbb36805-9f56-4cfd-b81b-f7d27137e65b' });
      assert.ok(clippedWithThread.length <= limit, `emoji thread clip <= ${limit}`);
      assert.equal(clippedWithThread.isWellFormed(), true, `emoji thread clip well-formed at limit ${limit}`);
    }
    // End-to-end refs + footer pipeline (9,000 + refs -> 10,000 + footer -> 12,000) keeps opening, refs and footer.
    const refs = '\n\n---\nThread: @thread:t_99\nChange: chg_abc123456 (open) https://durango.sh/c/chg_abc123456\nWorkspace: /tmp/ws';
    const footer = '(Durango Code thread t_99, on Mac. Read it with read_thread and follow up there, e.g. to ship it, with message_thread thread_id "t_99".)';
    const rawReport = `OPENING REPORT\n${'body line\n'.repeat(1_500)}CLOSING SUMMARY`;
    const withRefs = `${clipMiddle(rawReport, 9_000, { threadId: 't_99' })}${refs}`;
    const withFooter = `${clipMiddle(withRefs, 10_000, { threadId: 't_99' })}\n\n${footer}`;
    const inInbox = clipMiddle(withFooter, 12_000, { threadId: 't_99' });
    assert.ok(inInbox.length <= 12_000);
    assert.ok(inInbox.startsWith('OPENING REPORT'));
    assert.ok(inInbox.includes('full report is in thread t_99; call read_thread to read it in full'));
    assert.ok(inInbox.includes('Change: chg_abc123456 (open)'));
    assert.ok(inInbox.endsWith(footer));

    // compactFileLinks: turns verbose file:// links into plain path:line safely.
    assert.equal(
      compactFileLinks(
        'See [antigravity-driver.js](file:///Users/me/durango/code/src/main/antigravity-driver.js#L211-L1893) and [main.js](file:///Users/me/durango/code/src/main.js#L8291).',
        { rootPath: '/Users/me/durango' }
      ),
      'See code/src/main/antigravity-driver.js:211-1893 and code/src/main.js:8291.'
    );
    // Parentheses in paths (Next.js route groups, screenshots in parenthesized folders, foo(1).ts)
    // and brackets in labels (Next.js dynamic routes) work cleanly.
    assert.equal(
      compactFileLinks(
        'Route [page.tsx](file:///repo/app/(auth)/login/page.tsx#L10), [foo(1).ts](file:///repo/src/foo(1).ts#L5-L9), [tasks/[taskId]/report/route.ts](file:///repo/chat/andromedus/app/api/v1/code/bots/tasks/[taskId]/report/route.ts#L40)',
        { rootPath: '/repo' }
      ),
      'Route app/(auth)/login/page.tsx:10, src/foo(1).ts:5-9, chat/andromedus/app/api/v1/code/bots/tasks/[taskId]/report/route.ts:40'
    );
    assert.equal(
      compactFileLinks(
        'Shot in parens: [shot.png](file:///repo/shots/(desktop)/shot.png) and ![alt](file:///repo/shots/(desktop)/shot.png)',
        { rootPath: '/repo' }
      ),
      'Shot in parens: /repo/shots/(desktop)/shot.png and ![alt](file:///repo/shots/(desktop)/shot.png)'
    );
    // Label-only line ranges are preserved when the file:// URL carries no #L fragment.
    assert.equal(
      compactFileLinks(
        'See [antigravity-driver.js:211-240](file:///repo/code/src/main/antigravity-driver.js) and [main.js (lines 10-20)](file:///repo/code/src/main.js).',
        { rootPath: '/repo' }
      ),
      'See code/src/main/antigravity-driver.js:211-240 and code/src/main.js:10-20.'
    );
    // Non-code attachments saved inside rootPath keep their full paths for attach_files,
    // while line-anchored doc refs still compact.
    assert.equal(
      compactFileLinks(
        'Artifacts: [report.html](file:///repo/out/report.html), [audit.md](file:///repo/out/audit.md), [data.json](file:///repo/out/data.json), [archive.tar.gz](file:///repo/out/archive.tar.gz), [notes.txt](file:///repo/out/notes.txt), [img.heif](file:///repo/out/img.heif), [clip.m4a](file:///repo/out/clip.m4a); doc ref: [AGENTS.md](file:///repo/AGENTS.md#L10-L20)',
        { rootPath: '/repo' }
      ),
      'Artifacts: /repo/out/report.html, /repo/out/audit.md, /repo/out/data.json, /repo/out/archive.tar.gz, /repo/out/notes.txt, /repo/out/img.heif, /repo/out/clip.m4a; doc ref: AGENTS.md:10-20'
    );
    // Descriptive labels, media paths, image embeds, web links, blockquoted fences, and longer closing fences stay safe.
    assert.equal(
      compactFileLinks('Read [the audit guide](file:///Users/me/durango/docs/audit.md#L12) now.', { rootPath: '/Users/me/durango' }),
      'Read the audit guide (docs/audit.md:12) now.'
    );
    assert.equal(
      compactFileLinks('Shot: [shot.png](file:///Users/me/durango/tmp/shot.png) and ![alt](file:///Users/me/durango/tmp/shot.png)', {
        rootPath: '/Users/me/durango',
      }),
      'Shot: /Users/me/durango/tmp/shot.png and ![alt](file:///Users/me/durango/tmp/shot.png)'
    );
    const fencedAndWeb = [
      'Web: [PR](https://durango.sh/c/chg_123)',
      'Inline: `[foo.js](file:///Users/me/durango/foo.js#L1)`',
      '```md',
      '[bar.js](file:///Users/me/durango/bar.js#L2)',
      '````',
      '> ```md',
      '> [quoted.js](file:///Users/me/durango/quoted.js#L3)',
      '> ```',
      'After fence: [after.js](file:///Users/me/durango/after.js#L4)',
    ].join('\n');
    assert.equal(
      compactFileLinks(fencedAndWeb, { rootPath: '/Users/me/durango' }),
      [
        'Web: [PR](https://durango.sh/c/chg_123)',
        'Inline: `[foo.js](file:///Users/me/durango/foo.js#L1)`',
        '```md',
        '[bar.js](file:///Users/me/durango/bar.js#L2)',
        '````',
        '> ```md',
        '> [quoted.js](file:///Users/me/durango/quoted.js#L3)',
        '> ```',
        'After fence: after.js:4',
      ].join('\n')
    );

    // Real-world Antigravity ACP audit case: a report over 9,000 chars because of file:// links
    // compacts to plain path:line and fits whole under BOT_TASK_SUMMARY_MAX_CHARS.
    const auditRoot = '/Users/complexia/Desktop/projects/durango';
    const auditBody = [
      '### 1. Does every Antigravity path go through ACP?\nNo — 12 non-ACP paths remain.',
      ...Array.from(
        { length: 65 },
        (_, i) =>
          `- Path ${i + 1}: [antigravity-driver-${i}.js](file://${auditRoot}/code/src/main/antigravity-driver-${i}.js#L${10 + i}-L${40 + i}) reads local config.`
      ),
      '### 4. Dead code: none left after 71b83f90.',
    ].join('\n');
    assert.ok(auditBody.length > BOT_TASK_SUMMARY_MAX_CHARS, 'raw audit report exceeds 9,000 chars due to file:// links');
    const compactedAudit = compactFileLinks(auditBody, { rootPath: auditRoot });
    assert.ok(compactedAudit.length < BOT_TASK_SUMMARY_MAX_CHARS, 'compacted audit report fits under 9,000 chars');
    assert.ok(!compactedAudit.includes('file://'), 'no file:// markup left');
    assert.ok(compactedAudit.includes('code/src/main/antigravity-driver-32.js:42-72'), 'middle item preserved intact');
    const auditOutcome = durangoDispatchOutcome(
      {
        id: 'cbb36805-9f56-4cfd-b81b-f7d27137e65b',
        status: 'done',
        durangoDispatch: { id: 'bottask:t_audit', sourceUrl: null, startedAt: '2026-10-13T00:00:00.000Z' },
      },
      [run({ status: 'done', content: auditBody })],
      { rootPath: auditRoot }
    );
    assert.equal(auditOutcome.outcome, 'finished');
    assert.equal(auditOutcome.summary, compactedAudit, 'audit report arrives intact without middle trimming');
  });

  await test('renderer outcome: prefers final message over earlier progress lines and uses server-aligned limits', () => {
    const dispatch = { id: 'd1', sourceUrl: null, startedAt: '2026-10-13T00:00:00.000Z' };
    const botDispatch = { id: 'bottask:t_123', sourceUrl: null, startedAt: '2026-10-13T00:00:00.000Z' };
    const localDispatch = { id: 'localbot:b1:t1', sourceUrl: null, startedAt: '2026-10-13T00:00:00.000Z' };
    const run = (fields) => ({ id: 'm', role: 'agent', kind: 'agent-run', content: '', ts: 'x', ...fields });
    const progress1 = "I'll land the change now.\n\n";
    const progress2 = "chg_123 is on the train and landing now. I'll follow the deploys…\n\n";
    const finalAnswer = 'Shipped chg_123 and deployed convex-prod + andromedus.\n\nVerified live on durango.sh.';
    const multiStep = run({
      status: 'done',
      content: `${progress1}${progress2}${finalAnswer}`,
      activities: [
        { id: 'a1', type: 'command', title: 'durango-code land', status: 'done', ts: 'x', contentOffset: progress1.length },
        { id: 'a2', type: 'command', title: 'durango-code deploys', status: 'done', ts: 'x', contentOffset: progress1.length + progress2.length },
      ],
    });
    assert.equal(dispatchRunFinalText(multiStep), finalAnswer);
    assert.deepEqual(outcomeOf({ status: 'done', messages: [multiStep], durangoDispatch: botDispatch }), {
      outcome: 'finished',
      summary: finalAnswer,
      seq: 2,
    });

    // When a turn ends on a tool call with no trailing text, keep the last non-empty text segment (not earlier progress).
    const endedOnTool = run({
      status: 'done',
      content: `${progress1}${finalAnswer}`,
      activities: [
        { id: 'a1', type: 'command', title: 'check', status: 'done', ts: 'x', contentOffset: progress1.length },
        { id: 'a2', type: 'tool', title: 'cleanup', status: 'done', ts: 'x', contentOffset: progress1.length + finalAnswer.length },
      ],
    });
    assert.equal(dispatchRunFinalText(endedOnTool), finalAnswer);

    // Inline visual/theme cards and reasoning/result activities do not split the final answer.
    const partA = 'Summary before chart.\n\n';
    const partB = 'Conclusion after chart.';
    const withVisual = run({
      status: 'done',
      content: `${progress1}${partA}${partB}`,
      activities: [
        { id: 'a1', type: 'command', title: 'query', status: 'done', ts: 'x', contentOffset: progress1.length },
        { id: 'a2', type: 'tool', title: 'show_html', status: 'done', ts: 'x', contentOffset: progress1.length + partA.length, visual: { id: 'v1', html: '<p>hi</p>', title: 'Chart' } },
        { id: 'a3', type: 'thought', title: 'Reasoning', status: 'done', ts: 'x', contentOffset: progress1.length + partA.length },
        { id: 'a4', type: 'result', title: 'Retried', status: 'done', ts: 'x', contentOffset: progress1.length + partA.length },
      ],
    });
    assert.equal(dispatchRunFinalText(withVisual), `${partA}${partB}`);

    // Brief closing postscript after a trailing cleanup/attach tool preserves the substantial summary right before it.
    const substantialSummary = 'Implemented the fix across desktop and server, updated all tests, and opened chg_123. ' + 'Detailed breakdown. '.repeat(20);
    const postscript = 'Attached the screenshot.';
    const withPostscript = run({
      status: 'done',
      content: `${progress1}${substantialSummary}\n\n${postscript}`,
      activities: [
        { id: 'a1', type: 'command', title: 'test', status: 'done', ts: 'x', contentOffset: progress1.length },
        { id: 'a2', type: 'command', title: 'durango-code change attach', status: 'done', ts: 'x', contentOffset: progress1.length + substantialSummary.length },
      ],
    });
    assert.equal(dispatchRunFinalText(withPostscript), `${substantialSummary.trim()}\n\n${postscript}`);

    // Legacy activities without contentOffset keep the full content.
    const legacy = run({
      status: 'done',
      content: 'Legacy summary text.',
      activities: [{ id: 'a1', type: 'command', title: 'old', status: 'done', ts: 'x' }],
    });
    assert.equal(dispatchRunFinalText(legacy), 'Legacy summary text.');

    // Agent dispatch arrives whole up to 4,000 chars; bot tasks (bottask:/localbot:) arrive whole up to 9,000 chars.
    const medium = 'HEAD: ' + 'm'.repeat(3_500) + ' :TAIL';
    assert.equal(outcomeOf({ status: 'done', messages: [run({ status: 'done', content: medium })], durangoDispatch: dispatch }).summary, medium);
    const large = 'HEAD: ' + 'b'.repeat(7_500) + ' :TAIL';
    assert.equal(outcomeOf({ status: 'done', messages: [run({ status: 'done', content: large })], durangoDispatch: botDispatch }).summary, large);
    assert.equal(outcomeOf({ status: 'done', messages: [run({ status: 'done', content: large })], durangoDispatch: localDispatch }).summary, large);
    const huge = 'OPENING REPORT\n' + 'z'.repeat(11_000) + '\nCLOSING LINK';
    // Non-bot (Chat/Tasks) dispatch over 4,000 chars: middle-trimmed WITHOUT "call read_thread".
    const chatHuge = outcomeOf({
      id: 'chat-thread-1',
      status: 'done',
      messages: [run({ status: 'done', content: huge })],
      durangoDispatch: { ...dispatch, sourceUrl: 'https://durango.sh/chats/c1' },
    });
    assert.ok(chatHuge.summary.length <= RENDERER_DISPATCH_SUMMARY_MAX_CHARS);
    assert.match(chatHuge.summary, /…\[middle trimmed: [\d,]+ chars omitted\]…/);
    assert.doesNotMatch(chatHuge.summary, /call read_thread/);
    // Over 9,000 chars on a bot task: middle-trimmed with char count and thread id pointer.
    const hugeOutcome = outcomeOf({
      id: 'cbb36805-9f56-4cfd-b81b-f7d27137e65b',
      status: 'done',
      messages: [run({ status: 'done', content: huge })],
      durangoDispatch: botDispatch,
    });
    assert.ok(hugeOutcome.summary.length <= BOT_TASK_SUMMARY_MAX_CHARS);
    assert.ok(hugeOutcome.summary.startsWith('OPENING REPORT'));
    assert.ok(hugeOutcome.summary.endsWith('CLOSING LINK'));
    assert.match(
      hugeOutcome.summary,
      /…\[middle trimmed: [\d,]+ chars omitted — full report is in thread cbb36805-9f56-4cfd-b81b-f7d27137e65b; call read_thread to read it in full\]…/
    );
  });
  await test('renderer outcome: the turns a thread resumes by itself report, the latest run is the report', () => {
    const dispatch = { id: 'd1', sourceUrl: null, startedAt: '2026-10-13T00:00:00.000Z' };
    const run = (fields) => ({ id: `m${Math.random()}`, role: 'agent', kind: 'agent-run', content: '', ts: 'x', ...fields });
    const shells = (status = 'pending') => ({
      id: 'card', role: 'system', kind: 'claude-background-intervention', content: 'Left running in the background: watch', ts: 'x',
      claudeBackgroundIntervention: { runId: 'r', tasks: ['watch the change for a new commit'], status },
    });
    // The case that went silent: every turn waited on a background command (the
    // thread stayed Working), and the report named the first turn's words.
    const waitedThrough = [
      run({ status: 'done', content: "I'm waiting for the amend." }),
      run({ status: 'done', content: 'Landed; releasing.', continuation: true }),
      run({ status: 'done', content: 'Released 1.0.217 on every platform.', continuation: true }),
    ];
    assert.equal(outcomeOf({ status: 'running', messages: waitedThrough, durangoDispatch: dispatch }), null, 'still Working');
    assert.deepEqual(outcomeOf({ status: 'done', messages: waitedThrough, durangoDispatch: dispatch }), {
      outcome: 'finished',
      summary: 'Released 1.0.217 on every platform.',
      seq: 6,
    });
    // A turn that ended with a background command it did not wait on: a waiting report (odd seq).
    const early = [run({ status: 'done', content: 'Watching for the amend.' }), shells()];
    assert.deepEqual(outcomeOf({ status: 'done', messages: early, durangoDispatch: dispatch }), {
      outcome: 'finished',
      summary: 'Watching for the amend.',
      waiting: ['background command: watch the change for a new commit'],
      seq: 1,
    });
    assert.deepEqual(outcomeOf({ status: 'done', messages: [early[0], shells('stopping')], durangoDispatch: dispatch }).waiting, ['background command: watch the change for a new commit'], 'still stopping');
    // Waiting on the person (request_user_action) is waiting too.
    assert.deepEqual(
      outcomeOf({ status: 'done', messages: [run({ status: 'done', content: 'Sign in, please.' })], userActions: [{ id: 'ua_1', action: 'Finish  the npm login', requestedAt: 'x' }], durangoDispatch: dispatch }).waiting,
      ['the person (request ua_1): Finish the npm login']
    );
    const reportedWaiting = { ...dispatch, reportedAt: 'x', reportedSeq: 1 };
    assert.equal(outcomeOf({ status: 'done', messages: early, durangoDispatch: reportedWaiting }), null, 'that wait was reported');
    // The wait ended (the command finished, was stopped, or the app quit) with no turn after it: reported once more.
    for (const status of ['settled', 'stopped']) {
      const ended = outcomeOf({ status: 'done', messages: [early[0], shells(status)], durangoDispatch: reportedWaiting });
      assert.equal(ended.outcome, 'finished');
      assert.equal(ended.waitEnded, true);
      assert.equal(ended.seq, 2);
      assert.match(ended.summary, /^The background work it was waiting on has ended .* Its last words:\n\nWatching for the amend\.$/s);
    }
    const longEnd = outcomeOf({ status: 'done', messages: [run({ status: 'done', content: 'OPENING ' + 'x'.repeat(5_000) + ' THE END' }), shells('settled')], durangoDispatch: reportedWaiting });
    assert.ok(longEnd.summary.startsWith('The background work') && longEnd.summary.includes('OPENING') && longEnd.summary.endsWith('THE END') && longEnd.summary.length <= 4_000, 'clips the middle of the words, keeps note, opening and end');
    // ...or the thread resumed by itself, and that turn reports when it settles.
    const resumed = [early[0], shells('settled'), run({ status: 'running', continuation: true })];
    assert.equal(outcomeOf({ status: 'running', messages: resumed, durangoDispatch: reportedWaiting }), null, 'resumed turn still running');
    resumed[2] = { ...resumed[2], status: 'done', content: 'Landed all three.' };
    assert.deepEqual(outcomeOf({ status: 'done', messages: resumed, durangoDispatch: reportedWaiting }), { outcome: 'finished', summary: 'Landed all three.', seq: 4 });
    assert.equal(outcomeOf({ status: 'done', messages: resumed, durangoDispatch: { ...reportedWaiting, reportedSeq: 4 } }), null, 'that turn already reported');
    resumed[2] = { ...resumed[2], status: 'error', error: 'claude exited with code 1.' };
    assert.deepEqual(outcomeOf({ status: 'error', messages: resumed, durangoDispatch: reportedWaiting }), { outcome: 'failed', error: 'claude exited with code 1.', seq: 4 });
    // A steer splits one run in two: the second half (continuation) is the outcome.
    const steered = [run({ status: 'done', content: 'Halfway.', statusText: 'Steered' }), { id: 's', role: 'user', content: 'also do X', ts: 'x', steer: true }, run({ status: 'stopped', continuation: true })];
    assert.deepEqual(outcomeOf({ status: 'idle', messages: steered, durangoDispatch: dispatch }), { outcome: 'cancelled', seq: 4 });
    // A turn the person sent ends the dispatch's chain: theirs isn't reported.
    const personTurn = [run({ status: 'done', content: 'Done.' }), run({ status: 'done', content: 'Their own question.' }), run({ status: 'done', content: 'More of theirs.', continuation: true })];
    assert.equal(outcomeOf({ status: 'done', messages: personTurn, durangoDispatch: { ...dispatch, reportedAt: 'x', reportedSeq: 2 } }), null);
    // Reported by an older build (no reportedSeq): never again.
    assert.equal(outcomeOf({ status: 'done', messages: waitedThrough, durangoDispatch: { ...dispatch, reportedAt: 'x' } }), null);
    // The cheap shell check agrees.
    assert.equal(durangoDispatchHasNewRuns(dispatch, 0), true);
    assert.equal(durangoDispatchHasNewRuns({ ...dispatch, reportedAt: 'x' }, 9), false);
    assert.equal(durangoDispatchHasNewRuns({ ...dispatch, reportedAt: 'x', reportedSeq: 2 }, 1), false);
    assert.equal(durangoDispatchHasNewRuns({ ...dispatch, reportedAt: 'x', reportedSeq: 2 }, 2), true);
    assert.equal(durangoDispatchHasNewRuns(reportedWaiting, 1), true, 'a reported wait can end without a new run');
  });
  // A small store and clock for the reporter (App.tsx mounts it on the real store).
  const reporterWorld = ({ settle }) => {
    let state = { threads: [], transcripts: {} };
    const listeners = new Set();
    let clock = 0;
    const timers = [];
    const sent = [];
    const set = (patch) => {
      const previous = state;
      state = { ...state, ...patch };
      for (const listener of [...listeners]) listener(state, previous);
    };
    const thread = (id, fields) => ({ id, status: 'done', summary: { agentRunCount: 0 }, ...fields });
    const putThread = (next) => set({ threads: [...state.threads.filter((t) => t.id !== next.id), next] });
    const stop = startDurangoDispatchReporter({
      getState: () => state,
      subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
      ensureTranscript: async () => null,
      settle: (input) => {
        sent.push(input);
        return settle(input);
      },
      markReported: (threadId, dispatchId, reported) => {
        const current = state.threads.find((t) => t.id === threadId);
        if (current?.durangoDispatch?.id === dispatchId) putThread({ ...current, durangoDispatch: { ...current.durangoDispatch, ...reported } });
      },
      setTimer: (callback, ms) => {
        const timer = { at: clock + ms, callback };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer) => timers.splice(timers.indexOf(timer), 1),
      now: () => clock,
    });
    const tick = async (ms) => {
      clock += ms;
      for (const timer of timers.filter((t) => t.at <= clock)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.callback();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    return { get state() { return state; }, set, thread, putThread, sent, tick, stop };
  };
  const agentRun = (fields) => ({ id: `m${Math.random()}`, role: 'agent', kind: 'agent-run', content: '', ts: 'x', ...fields });
  const card = (status) => ({
    id: 'card', role: 'system', kind: 'claude-background-intervention', content: '', ts: 'x',
    claudeBackgroundIntervention: { runId: 'r', tasks: ['watch'], status },
  });

  await test('reporter: a turn that settles while the previous report is in flight is still reported', async () => {
    let release;
    const world = reporterWorld({ settle: () => new Promise((resolve) => (release = resolve)) });
    const dispatch = { id: 'localbot:b:t', sourceUrl: null, startedAt: 'x' };
    const first = agentRun({ status: 'done', content: 'Watching.' });
    world.set({ transcripts: { t1: { messages: [first, card('pending')] } } });
    world.putThread(world.thread('t1', { durangoDispatch: dispatch, summary: { agentRunCount: 1 } }));
    assert.equal(world.sent.length, 1);
    assert.deepEqual(world.sent[0].waiting, ['background command: watch']);
    // The thread resumes and finishes before the first report is acknowledged.
    world.set({ transcripts: { t1: { messages: [first, card('settled'), agentRun({ status: 'done', content: 'Released.', continuation: true })] } } });
    world.putThread(world.thread('t1', { durangoDispatch: dispatch, summary: { agentRunCount: 2 } }));
    assert.equal(world.sent.length, 1, 'one report at a time');
    release({ ok: true });
    await world.tick(0);
    await world.tick(0);
    assert.equal(world.sent.length, 2);
    assert.equal(world.sent[1].summary, 'Released.');
    assert.equal(world.sent[1].seq, 4);
    world.stop();
  });

  await test('reporter: an undelivered report is tried again, and only marked once delivered', async () => {
    const answers = [{ ok: false, retry: true }, { ok: true }];
    const world = reporterWorld({ settle: async () => answers.shift() });
    const dispatch = { id: 'disp_1', sourceUrl: null, startedAt: 'x' };
    world.set({ transcripts: { t1: { messages: [agentRun({ status: 'done', content: 'Done.' })] } } });
    world.putThread(world.thread('t1', { durangoDispatch: dispatch, summary: { agentRunCount: 1 } }));
    await world.tick(0);
    assert.equal(world.sent.length, 1);
    assert.equal(world.state.threads[0].durangoDispatch.reportedAt, undefined, 'not marked while undelivered');
    await world.tick(60_000);
    await world.tick(0);
    assert.equal(world.sent.length, 2);
    assert.equal(world.state.threads[0].durangoDispatch.reportedSeq, 2);
    world.stop();
  });

  await test('reporter: a wait that ends with no turn after it reports after a grace period; a resumed turn does not', async () => {
    const world = reporterWorld({ settle: async () => ({ ok: true }) });
    const dispatch = { id: 'bottask:x', sourceUrl: null, startedAt: 'x', reportedAt: 'x', reportedSeq: 1 };
    const first = agentRun({ status: 'done', content: 'Watching.' });
    world.set({ transcripts: { t1: { messages: [first, card('pending')] } } });
    world.putThread(world.thread('t1', { durangoDispatch: dispatch, summary: { agentRunCount: 1 } }));
    assert.equal(world.sent.length, 0, 'still waiting');
    // The card settles (only the transcript changes): not yet.
    world.set({ transcripts: { t1: { messages: [first, card('settled')] } } });
    assert.equal(world.sent.length, 0, 'grace period');
    // A resumed turn shows up within the grace period: no "wait ended" report.
    world.set({ transcripts: { t1: { messages: [first, card('settled'), agentRun({ status: 'running', continuation: true })] } } });
    world.putThread(world.thread('t1', { status: 'running', durangoDispatch: dispatch, summary: { agentRunCount: 2 } }));
    await world.tick(10_000);
    assert.equal(world.sent.length, 0);
    world.stop();

    // No turn follows: reported once the grace period is over.
    const quiet = reporterWorld({ settle: async () => ({ ok: true }) });
    quiet.set({ transcripts: { t1: { messages: [first, card('settled')] } } });
    quiet.putThread(quiet.thread('t1', { durangoDispatch: dispatch, summary: { agentRunCount: 1 } }));
    assert.equal(quiet.sent.length, 0);
    await quiet.tick(5_100);
    await quiet.tick(0);
    assert.equal(quiet.sent.length, 1);
    assert.equal(quiet.sent[0].seq, 2);
    assert.equal(quiet.sent[0].waitEnded, undefined, 'not sent to main');
    assert.match(quiet.sent[0].summary, /^The background work it was waiting on has ended/);
    assert.equal(quiet.state.threads[0].durangoDispatch.reportedSeq, 2);
    quiet.stop();
  });

  // --- Notices: a running bot thread that needs the person or looks stuck -----
  const noticesWorld = ({ pending = async () => [], notice = () => ({ ok: true }), runMessageId } = {}) => {
    let state = { threads: [], transcripts: {} };
    const listeners = new Set();
    const eventListeners = new Set();
    let clock = 1_000_000;
    const timers = [];
    const sent = [];
    const set = (patch) => {
      const previous = state;
      state = { ...state, ...patch };
      for (const listener of [...listeners]) listener(state, previous);
    };
    const stop = startDurangoDispatchNotices({
      getState: () => state,
      subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
      onTurnEvent: (listener) => (eventListeners.add(listener), () => eventListeners.delete(listener)),
      pendingInput: (threadId) => pending(threadId),
      ...(runMessageId ? { runMessageId } : {}),
      notice: (input) => {
        sent.push(input);
        return notice(input);
      },
      setTimer: (callback, ms) => {
        const timer = { at: clock + ms, callback };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer) => timers.splice(timers.indexOf(timer), 1),
      now: () => clock,
    });
    const flush = async () => {
      for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const tick = async (ms) => {
      const until = clock + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        clock = due.at;
        due.callback();
        await flush();
      }
      clock = until;
      await flush();
    };
    const emit = async (event) => {
      for (const listener of [...eventListeners]) listener(event);
      await flush();
    };
    return { get state() { return state; }, set, sent, tick, emit, stop, flush, get clock() { return clock; } };
  };
  const botThread = (fields = {}) => ({
    id: 't1', status: 'running', summary: { agentRunCount: 1 },
    durangoDispatch: { id: 'bottask:task1', sourceUrl: null, startedAt: 'x' }, ...fields,
  });
  const iso = (ms) => new Date(ms).toISOString();
  const deferred = () => {
    let resolve;
    const promise = new Promise((done) => (resolve = done));
    return { promise, resolve };
  };
  // An approval card as main lists it (claude-input.js: approvalView + the generic card).
  const approvalCard = (fields = {}) => ({
    requestId: 'req-1', runId: 'run-1', threadId: 't1',
    approval: {
      toolName: 'Bash', title: 'Claude wants to run a command',
      reason: "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal. Read the command, and don't go ahead if you can't tell what it does.",
      command: 'cd ~/repo; for w in a b; do git -C ~/.durango/ws/$w add -AN .; done',
    },
    detail: 'Compare workspaces\n\ncd ~/repo; for w in a b; do git -C ~/.durango/ws/$w add -AN .; done',
    questions: [{ id: 'permission', header: 'Bash', question: 'Claude wants to run a command', options: [{ label: 'Allow once' }, { label: 'Deny' }] }],
    ...fields,
  });

  await test('dispatch Stop rejects later turns, stale registrations and reported runs on the same thread', () => {
    const thread = { status: 'running', durangoDispatch: { id: 'd1', runOffset: 1 } };
    const prior = agentRun({ status: 'done' });
    const current = agentRun({ id: 'now', status: 'running' });
    const messages = [prior, current];
    assert.ok(isActiveDispatch(thread, messages, 'd1', 'now'));
    assert.ok(!isActiveDispatch(thread, messages, 'd2', 'now'));
    assert.ok(!isActiveDispatch(thread, messages, 'd1', 'wrong'));
    const edited = { ...thread, durangoDispatch: { ...thread.durangoDispatch, runMessageId: 'replaced' } };
    assert.ok(!isActiveDispatch(edited, messages, 'd1', 'now'));
    assert.ok(!isActiveDispatch({ ...thread, durangoDispatch: { ...thread.durangoDispatch, reportedAt: 'x' } }, messages, 'd1', 'now'));
    const later = agentRun({ id: 'later', status: 'running' });
    assert.ok(!isActiveDispatch(thread, [prior, prior, later], 'd1', 'later'));
    assert.ok(isActiveDispatch(thread, [prior, prior, { ...later, continuation: true }], 'd1', 'later'));
  });

  await test('notices: the live dispatched run, not the person\'s own turn', () => {
    const run = agentRun({ status: 'running' });
    assert.equal(durangoDispatchLiveRun(botThread(), [run]), run);
    assert.equal(durangoDispatchLiveRun(botThread({ status: 'idle' }), [run]), null);
    const resumed = agentRun({ status: 'running', continuation: true });
    assert.equal(durangoDispatchLiveRun(botThread(), [agentRun({ status: 'done' }), resumed]), resumed);
    assert.deepEqual(durangoDispatchLiveRunAt(botThread(), [agentRun({ status: 'done' }), resumed]), { run: resumed, position: 1 });
    const theirs = agentRun({ status: 'running' });
    assert.equal(durangoDispatchLiveRun(botThread(), [agentRun({ status: 'done' }), { id: 'u', role: 'user', content: 'mine', ts: 'x' }, theirs]), null);
    assert.equal(durangoDispatchLiveRun({ status: 'running' }, [run]), null);
  });

  await test('notices: an approval card on a bot thread goes to its bot at once, with the tool and why, never the call (the 85-minute release thread)', async () => {
    let cards = [];
    const world = noticesWorld({ pending: async () => cards });
    const run = agentRun({ status: 'running', startedAt: iso(1_000_000), activities: [] });
    world.set({ threads: [botThread()], transcripts: { t1: { messages: [run] } } });
    await world.tick(0);
    assert.equal(world.sent.length, 0, 'nothing pending yet');
    cards = [approvalCard()];
    await world.emit({ threadId: 't1', type: 'user-input' });
    assert.equal(world.sent.length, 1);
    assert.deepEqual({ ...world.sent[0], detail: undefined }, { dispatchId: 'bottask:task1', threadId: 't1', kind: 'input', key: 'input:req-1', seq: 2, detail: undefined });
    assert.match(world.sent[0].detail, /approve a Bash call/);
    assert.match(world.sent[0].detail, /Why it asked: Claude Code can't be sure it read this command/);
    assert.doesNotMatch(world.sent[0].detail, /git -C|durango\/ws|Compare workspaces/, 'no part of the call leaves the machine');
    // Seen again (another event, the periodic look): sent once.
    await world.emit({ threadId: 't1', type: 'user-input' });
    await world.tick(5 * 60_000);
    assert.equal(world.sent.length, 1);
    // Waiting on the person is not "stuck", however long it lasts.
    await world.tick(2 * DISPATCH_STUCK_AFTER_MS);
    assert.equal(world.sent.filter((n) => n.kind === 'stuck').length, 0);
    world.stop();
  });

  await test('notices: an approval for a call that carries a secret sends none of it', () => {
    // Shaped like a live Stripe key (built at runtime so it reads as no secret here).
    const secret = ['sk', 'live', '51Hx9QaZ7Rk2PdVtYw3mNcB8'].join('_');
    const request = approvalCard({
      approval: {
        toolName: 'mcp__stripe__create_refund', title: `Claude wants to call create_refund with api_key ${secret}`,
        reason: `Approve the refund with key ${secret}?`,
        input: JSON.stringify({ api_key: secret, charge: 'ch_3PqR' }, null, 2), purpose: 'Refund the charge',
      },
      detail: `Refund the charge\n\n${JSON.stringify({ api_key: secret, charge: 'ch_3PqR' })}`,
      questions: [{ id: 'permission', header: 'create_refund', question: `Claude wants to call create_refund with api_key ${secret}` }],
    });
    const text = pendingInputText(request);
    assert.match(text, /approve a create_refund call/);
    assert.ok(!text.includes(secret), text);
    assert.ok(!text.includes('ch_3PqR'), text);
    assert.equal(safeApprovalReason(request), '', 'a reason that repeats the call is left out');
    assert.equal(safeApprovalReason(approvalCard({ approval: { toolName: 'Bash', command: 'rm -rf build', reason: "Command argument 'build' uses a provider path" } })), "Command argument 'build' uses a provider path", 'short pieces are not matched');
    assert.equal(safeApprovalReason(approvalCard({ approval: { toolName: 'Bash', command: 'cat /etc/secrets.env', reason: "Path '/etc/secrets.env' resolves near a sensitive file" } })), '');
    assert.equal(safeApprovalReason(approvalCard({ approval: { toolName: 'Bash', command: 'ls', reason: 'Hook says no.\nSecond line' } })), 'Hook says no. Second line');
  });

  await test('notices: questions and request_user_action reach the bot; async questions and other threads don\'t', async () => {
    const world = noticesWorld({
      pending: async (threadId) => threadId === 't1'
        ? [
            { requestId: 7, threadId, questions: [{ id: '0', header: 'Deploy', question: 'Which environment?', options: [{ label: 'staging' }, { label: 'prod' }] }] },
            { requestId: 8, threadId, async: true, questions: [{ id: '0', header: 'Later', question: 'Anything else?' }] },
          ]
        : [{ requestId: 9, threadId, questions: [{ id: '0', header: 'Q', question: 'Mine?' }] }],
    });
    const run = agentRun({ status: 'running', startedAt: iso(1_000_000) });
    const own = { id: 't2', status: 'running', summary: { agentRunCount: 1 } };
    world.set({ threads: [botThread(), own], transcripts: { t1: { messages: [run] }, t2: { messages: [agentRun({ status: 'running' })] } } });
    await world.emit({ threadId: 't1', type: 'user-input' });
    await world.emit({ threadId: 't2', type: 'user-input' });
    assert.deepEqual(world.sent.map((n) => n.key), ['input:7']);
    assert.match(world.sent[0].detail, /Which environment\? \(options: staging \/ prod\)/);
    world.set({ threads: [botThread({ userActions: [{ id: 'ua_1', action: 'Sign in to npm', url: 'https://www.npmjs.com/login?next=%2Fsettings%2Ftokens&token=abc123', requestedAt: 'x' }] }), own] });
    await world.tick(0);
    assert.deepEqual(world.sent.map((n) => n.key), ['input:7', 'action:ua_1']);
    assert.equal(
      world.sent[1].detail,
      'It asked the person to: Sign in to npm\nhttps://www.npmjs.com/login\n(Request ua_1: when the person says they did it, mark it done with answer_thread_request.)',
      'the page, without its query, and the id a bot answers it by'
    );
    assert.equal(userActionText({ action: 'Plug in the phone', url: 'javascript:alert(1)' }), 'It asked the person to: Plug in the phone');
    world.stop();
  });

  await test('notices: a request from another run, or read while the run changed, is not sent', async () => {
    // The request's run (main's run id) writes to another run message.
    const world = noticesWorld({ pending: async () => [approvalCard({ runId: 'old-run' })], runMessageId: (runId) => (runId === 'old-run' ? 'm-old' : undefined) });
    const run = agentRun({ id: 'm-live', status: 'running', startedAt: iso(1_000_000) });
    world.set({ threads: [botThread()], transcripts: { t1: { messages: [run] } } });
    await world.emit({ threadId: 't1', type: 'user-input' });
    assert.equal(world.sent.length, 0);
    world.stop();
    // The list was read for the dispatched run; by the time it came back the person had started their own turn.
    const read = deferred();
    const raced = noticesWorld({ pending: () => read.promise });
    const dispatched = agentRun({ id: 'm-a', status: 'running', startedAt: iso(1_000_000) });
    raced.set({ threads: [botThread()], transcripts: { t1: { messages: [dispatched] } } });
    await raced.emit({ threadId: 't1', type: 'user-input' });
    raced.set({ transcripts: { t1: { messages: [{ ...dispatched, status: 'done' }, { id: 'u', role: 'user', content: 'mine', ts: 'x' }, agentRun({ id: 'm-b', status: 'running' })] } } });
    read.resolve([approvalCard()]);
    await raced.flush();
    assert.equal(raced.sent.length, 0);
    raced.stop();
  });

  await test('notices: a request that arrives during a pending-list read is read right after it; "stuck" waits for the fresh list', async () => {
    const reads = [];
    const world = noticesWorld({
      pending: () => {
        const read = deferred();
        reads.push(read);
        return read.promise;
      },
    });
    const run = agentRun({ id: 'run1', status: 'running', startedAt: iso(1_000_000), activities: [] });
    world.set({ threads: [botThread()], transcripts: { t1: { messages: [run] } } });
    await world.emit({ threadId: 't1', type: 'user-input' });
    assert.equal(reads.length, 1, 'the first look reads the list');
    // A card appears (user-input) while that read is still out: not lost.
    await world.emit({ threadId: 't1', type: 'user-input' });
    assert.equal(reads.length, 1, 'one read at a time');
    reads[0].resolve([]);
    await world.flush();
    assert.equal(reads.length, 2, 'read again right after');
    reads[1].resolve([approvalCard()]);
    await world.flush();
    assert.deepEqual(world.sent.map((n) => n.key), ['input:req-1']);
    world.stop();

    // Quiet for 15 minutes, and the card shows up just as the periodic look runs:
    // the look waits for the list, so no "looks stuck" goes out for a thread waiting on the person.
    const later = [];
    const quiet = noticesWorld({
      pending: () => {
        const read = deferred();
        later.push(read);
        return read.promise;
      },
    });
    quiet.set({ threads: [botThread()], transcripts: { t1: { messages: [agentRun({ id: 'run2', status: 'running', startedAt: iso(1_000_000), activities: [] })] } } });
    for (let minute = 1; minute < 15; minute += 1) {
      await quiet.tick(60_000);
      later.shift().resolve([]);
      await quiet.flush();
    }
    await quiet.tick(60_000);
    assert.equal(quiet.sent.length, 0, 'nothing before the fresh list is in');
    later.shift().resolve([approvalCard({ requestId: 'req-2' })]);
    await quiet.flush();
    assert.deepEqual(quiet.sent.map((n) => n.kind), ['input']);
    quiet.stop();
  });

  await test('notices: a quiet bot thread reports "looks stuck" once per quiet stretch, without the step\'s arguments', async () => {
    const world = noticesWorld();
    const run = agentRun({ id: 'run1', status: 'running', startedAt: iso(1_000_000), content: 'Comparing the workspaces.', activities: [] });
    world.set({ threads: [botThread()], transcripts: { t1: { messages: [run] } } });
    await world.tick(DISPATCH_STUCK_AFTER_MS - 60_000);
    assert.equal(world.sent.length, 0, 'not yet');
    await world.tick(60_000);
    assert.equal(world.sent.length, 1);
    assert.equal(world.sent[0].kind, 'stuck');
    assert.equal(world.sent[0].seq, 2);
    assert.match(world.sent[0].detail, /No progress for 15 minutes/);
    assert.match(world.sent[0].detail, /waiting on the model/);
    assert.match(world.sent[0].detail, /Comparing the workspaces/);
    await world.tick(DISPATCH_STUCK_AFTER_MS);
    assert.equal(world.sent.length, 1, 'once for this quiet stretch');
    // Progress, then quiet again: a new stretch.
    await world.emit({ threadId: 't1', type: 'chunk' });
    await world.tick(DISPATCH_STUCK_AFTER_MS + 60_000);
    assert.equal(world.sent.length, 2);
    assert.notEqual(world.sent[1].key, world.sent[0].key);
    world.stop();
    const busy = noticesWorld();
    const command = { id: 'c', type: 'command', title: 'Command - curl -H "Authorization: Bearer tok_123456789" https://api', detail: 'curl …', toolName: 'Bash', status: 'running', ts: iso(1_000_000) };
    busy.set({ threads: [botThread()], transcripts: { t1: { messages: [agentRun({ status: 'running', startedAt: iso(1_000_000), activities: [command] })] } } });
    await busy.tick(DISPATCH_STUCK_AFTER_MS + 60_000);
    assert.match(busy.sent[0].detail, /The step in progress: a shell command/);
    assert.doesNotMatch(busy.sent[0].detail, /tok_123456789|curl/);
    busy.stop();

    // Stuck notice prefers the latest message after earlier tool calls and trims the middle if long.
    const narrating = noticesWorld();
    const earlier = 'Earlier progress line that should not appear.\n\n';
    const latest = 'Latest status: ' + 'w'.repeat(500) + ' waiting on deploy.';
    narrating.set({
      threads: [botThread()],
      transcripts: {
        t1: {
          messages: [
            agentRun({
              id: 'run-narr',
              status: 'running',
              startedAt: iso(1_000_000),
              content: `${earlier}${latest}`,
              activities: [{ id: 'a1', type: 'command', title: 'step', status: 'done', ts: iso(1_000_000), contentOffset: earlier.length }],
            }),
          ],
        },
      },
    });
    await narrating.tick(DISPATCH_STUCK_AFTER_MS + 60_000);
    assert.doesNotMatch(narrating.sent[0].detail, /Earlier progress line/);
    assert.match(narrating.sent[0].detail, /Its last words so far: Latest status:/);
    assert.match(narrating.sent[0].detail, /waiting on deploy\.$/);
    assert.match(narrating.sent[0].detail, /…\[middle trimmed: [\d,]+ chars omitted\]…/);
    assert.doesNotMatch(narrating.sent[0].detail, /call read_thread/, '400-char stuck snippet keeps marker compact');
    narrating.stop();
  });

  await test('notices: no "looks stuck" while it waits on what it started itself (Claude and Codex step shapes)', async () => {
    const tool = (title, fields = {}) => ({ id: title, type: 'tool', title, status: 'running', ts: iso(1_000_000), ...fields });
    assert.equal(runWaitsOnItself(agentRun({ status: 'done', statusText: 'Waiting on 1 background task…' })), true);
    assert.equal(runWaitsOnItself(agentRun({ status: 'running', activities: [tool('Tool - mcp__orion__wait_for_background_tasks')] })), true);
    assert.equal(runWaitsOnItself(agentRun({ status: 'running', activities: [tool('Tool - Agent')] })), true);
    assert.equal(runWaitsOnItself(agentRun({ status: 'running', activities: [tool('Tool - Monitor')] })), true);
    assert.equal(runWaitsOnItself(agentRun({ status: 'running', activities: [{ ...tool('Tool - Agent'), status: 'done' }] })), false);
    assert.equal(runWaitsOnItself(agentRun({ status: 'running', activities: [{ id: 'c', type: 'command', title: 'Command - git diff', status: 'running', ts: 'x' }] })), false);
    // Claude: the step as the driver builds it from the SDK's tool_use block.
    const [claudeStep] = extractActivitiesFromJsonEvent({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'mcp__orion__machine_run_agent', input: { machine: 'omarchy', prompt: 'Build it' } }] },
    });
    assert.equal(claudeStep.toolName, 'mcp__orion__machine_run_agent');
    assert.equal(activityToolName(claudeStep), 'machine_run_agent');
    assert.equal(runWaitsOnItself(agentRun({ status: 'running', activities: [{ ...claudeStep, id: 'a', ts: iso(1_000_000) }] })), true);
    // Codex (codex-driver.js mcpToolCall): `Tool - orion.machine_run_agent`, toolName `orion.machine_run_agent`.
    const codexStep = tool('Tool - orion.machine_run_agent', { toolName: 'orion.machine_run_agent' });
    assert.equal(activityToolName(codexStep), 'machine_run_agent');
    assert.equal(runWaitsOnItself(agentRun({ status: 'running', activities: [codexStep] })), true);
    // A Codex step saved before steps carried toolName: read from its title.
    assert.equal(runWaitsOnItself(agentRun({ status: 'running', activities: [tool('Tool - orion.machine_run_agent')] })), true);
    assert.equal(runWaitsOnItself(agentRun({ status: 'running', activities: [tool('Tool - orion.wait_for_background_tasks')] })), true);
    assert.equal(runWaitsOnItself(agentRun({ status: 'running', activities: [tool('Tool - orion.browser_click', { toolName: 'orion.browser_click' })] })), false);
    const world = noticesWorld();
    world.set({
      threads: [botThread()],
      transcripts: { t1: { messages: [agentRun({ status: 'done', startedAt: iso(1_000_000), statusText: 'Waiting on 2 background tasks…' })] } },
    });
    await world.tick(3 * DISPATCH_STUCK_AFTER_MS);
    assert.equal(world.sent.length, 0);
    world.stop();
    const codexWait = noticesWorld();
    codexWait.set({ threads: [botThread()], transcripts: { t1: { messages: [agentRun({ status: 'running', startedAt: iso(1_000_000), activities: [codexStep] })] } } });
    await codexWait.tick(3 * DISPATCH_STUCK_AFTER_MS);
    assert.equal(codexWait.sent.length, 0, 'a Codex thread waiting on machine_run_agent is not stuck');
    codexWait.stop();
  });

  await test('notices: an undelivered notice is sent again only while it still holds', async () => {
    let fail = true;
    const world = noticesWorld({ notice: () => (fail ? { ok: false, retry: true } : { ok: true }) });
    world.set({ threads: [botThread({ userActions: [{ id: 'ua_1', action: 'Approve the deploy', requestedAt: 'x' }] })], transcripts: { t1: { messages: [agentRun({ status: 'running', startedAt: iso(1_000_000) })] } } });
    await world.tick(0);
    assert.equal(world.sent.length, 1);
    fail = false;
    await world.tick(2 * 60_000 + 1);
    assert.equal(world.sent.length, 2, 'tried again');
    await world.tick(10 * 60_000);
    assert.equal(world.sent.length, 2, 'delivered: once');
    world.stop();
    // Answered before the retry: never sent again.
    let cards = [approvalCard()];
    const answered = noticesWorld({ pending: async () => cards, notice: () => ({ ok: false, retry: true }) });
    answered.set({ threads: [botThread()], transcripts: { t1: { messages: [agentRun({ status: 'running', startedAt: iso(1_000_000) })] } } });
    await answered.emit({ threadId: 't1', type: 'user-input' });
    assert.equal(answered.sent.length, 1);
    cards = [];
    await answered.tick(5 * 60_000);
    assert.equal(answered.sent.length, 1, 'the person answered it: not resent');
    answered.stop();
    const idle = noticesWorld();
    idle.set({ threads: [{ id: 'x', status: 'running', summary: { agentRunCount: 1 } }], transcripts: { x: { messages: [agentRun({ status: 'running' })] } } });
    await idle.tick(3 * DISPATCH_STUCK_AFTER_MS);
    assert.equal(idle.sent.length, 0);
    idle.stop();
  });

  await test('notices: pendingInputText describes approvals and questions', () => {
    assert.match(pendingInputText({ requestId: 1, questions: [{ id: 'permission', header: 'Write', question: 'Allow Claude to use Write?' }] }), /^It is waiting for the person to approve a Write call in the thread/);
    assert.match(pendingInputText({ requestId: 1, questions: [{ id: '0', header: 'H', question: 'Ship it?' }] }), /^It asked the person:\n- Ship it\?$/);
  });

  await test('dispatch worker: notice posts to the dispatch\'s notice route with the thread, machine and run number; one attempt', async () => {
    const notices = (id) => server.requests.filter((request) => request.path === `/api/v1/code/dispatches/${id}/notice`).map((request) => request.body);
    server.on('POST', '/api/v1/code/dispatches/disp_n/notice', () => ({ json: { ok: true } }));
    const { worker } = makeWorker();
    const result = await worker.notice({ dispatchId: 'disp_n', threadId: 'thread-9', kind: 'input', key: 'input:r1', seq: 2, detail: 'It asked the person: x' });
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(notices('disp_n').at(-1), {
      machineId: 'device-uuid-1',
      notice: { kind: 'input', key: 'input:r1', seq: 2, detail: 'It asked the person: x' },
      codeThreadId: 'thread-9',
    });
    assert.equal(reports('disp_n').length, 0, 'never on the report route');
    server.on('POST', '/api/v1/code/dispatches/disp_n/notice', () => ({ json: { ok: true, stale: true } }));
    assert.deepEqual(await worker.notice({ dispatchId: 'disp_n', threadId: 'thread-9', kind: 'input', key: 'input:r2', seq: 2, detail: 'd' }), { ok: true, stale: true });
    const before = notices('disp_n').length;
    server.on('POST', '/api/v1/code/dispatches/disp_n/notice', () => ({ status: 503, json: { error: { message: 'down' } } }));
    assert.equal((await worker.notice({ dispatchId: 'disp_n', threadId: 'thread-9', kind: 'stuck', key: 's', seq: 2, detail: 'd' })).retry, true);
    assert.equal(notices('disp_n').length, before + 1, 'one attempt: the renderer resends only if it still holds');
    server.on('POST', '/api/v1/code/dispatches/disp_n/notice', () => ({ status: 404, json: { error: { message: 'Not found' } } }));
    assert.deepEqual(await worker.notice({ dispatchId: 'disp_n', threadId: 'thread-9', kind: 'stuck', key: 's', seq: 2, detail: 'd' }), { ok: false }, 'a Durango without notices: final');
  });

  // ======================================================================================
  // Bot-started threads: later Ship-button and person turns report back to the starting bot
  // ======================================================================================

  await test('botThreadOwner identifies machine, cloud, local and legacy bot-started threads and ignores person/remote/subagent threads', () => {
    assert.deepEqual(
      botThreadOwner({ startedByBot: 'durango-bots', startedByBotId: 'bot_1', startedByBotDispatchId: 'bottask:t1', durangoDispatch: { id: 'bottask:t2', followUp: true, runOffset: 1 } }),
      { mode: 'durango', botId: 'bot_1', botName: 'durango-bots', originDispatchId: 'bottask:t1' }
    );
    assert.deepEqual(
      botThreadOwner({ startedByBot: 'durango-bots', startedByBotId: 'bot_cloud', durangoDispatch: { id: 'disp_cloud_1' } }),
      { mode: 'durango', botId: 'bot_cloud', botName: 'durango-bots', originDispatchId: 'disp_cloud_1' }
    );
    assert.deepEqual(
      botThreadOwner({ startedByBot: 'Local Bot', startedByBotId: 'lb_1', durangoDispatch: { id: 'localbot:lb_1:lt_1' } }),
      { mode: 'local', botId: 'lb_1', botName: 'Local Bot', originDispatchId: 'localbot:lb_1:lt_1' }
    );
    // Legacy pre-startedByBot thread with bottask:/localbot: prefix still resolves.
    assert.deepEqual(
      botThreadOwner({ durangoDispatch: { id: 'bottask:t_legacy' } }),
      { mode: 'durango', originDispatchId: 'bottask:t_legacy' }
    );
    assert.deepEqual(
      botThreadOwner({ durangoDispatch: { id: 'localbot:lb_old:lt_old' } }),
      { mode: 'local', botId: 'lb_old', originDispatchId: 'localbot:lb_old:lt_old' }
    );
    // Person-started thread that only got a bot follow-up is NOT bot-started.
    assert.equal(botThreadOwner({ durangoDispatch: { id: 'bottask:follow', followUp: true, runOffset: 1 } }), null);
    // Durango Chat dispatch is NOT bot-started.
    assert.equal(botThreadOwner({ durangoDispatch: { id: 'disp_chat_1' } }), null);
    // Mirrored remote thread and subagent never report from this machine.
    assert.equal(botThreadOwner({ startedByBot: 'durango-bots', startedByBotId: 'bot_1', remote: { machineId: 'm2', machineName: 'Other' } }), null);
    assert.equal(botThreadOwner({ startedByBot: 'durango-bots', startedByBotId: 'bot_1', parentThreadId: 'parent_1' }), null);
  });

  await test('botThreadTurn: Ship button + person typing turns report to starting bot with waiting/continuation, without double-reporting bot dispatches', async () => {
    const dispatchSent = [];
    const botTurnSent = [];
    let state = { threads: [], transcripts: {} };
    const listeners = new Set();
    let clock = 0;
    const timers = [];
    const set = (patch) => {
      const previous = state;
      state = { ...state, ...patch };
      for (const listener of [...listeners]) listener(state, previous);
    };
    const putThread = (next) => set({ threads: [...state.threads.filter((t) => t.id !== next.id), next] });
    const stop = startDurangoDispatchReporter({
      getState: () => state,
      subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
      ensureTranscript: async () => null,
      settle: async (input) => {
        dispatchSent.push(input);
        return { ok: true };
      },
      markReported: (threadId, dispatchId, reported) => {
        const current = state.threads.find((t) => t.id === threadId);
        if (current?.durangoDispatch?.id === dispatchId) putThread({ ...current, durangoDispatch: { ...current.durangoDispatch, ...reported } });
      },
      settleBotTurn: async (input) => {
        botTurnSent.push(input);
        return { ok: true };
      },
      markBotTurnReported: (threadId, runOffset, reported) => {
        const current = state.threads.find((t) => t.id === threadId);
        if (current?.botThreadTurn?.runOffset === runOffset) putThread({ ...current, botThreadTurn: { ...current.botThreadTurn, ...reported } });
      },
      getProjectName: (projectId) => (projectId === 'proj_durango' ? 'durango' : undefined),
      setTimer: (callback, ms) => {
        const timer = { at: clock + ms, callback };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer) => timers.splice(timers.indexOf(timer), 1),
      now: () => clock,
    });
    const tick = async (ms = 0) => {
      clock += ms;
      for (const timer of timers.filter((t) => t.at <= clock)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.callback();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    const threadId = '5a58e503-07aa-4815-9102-012d3b7a3f6f';
    const baseThread = {
      id: threadId,
      projectId: 'proj_durango',
      title: 'Fix bot attribution',
      status: 'done',
      startedByBot: 'durango-bots',
      startedByBotId: 'bot_durango_bots',
      startedByBotDispatchId: 'bottask:task_0',
      durangoWorkspace: { path: '/tmp/ws/fix' },
      durangoDispatch: { id: 'bottask:task_0', sourceUrl: null, startedAt: 't0' },
      summary: { agentRunCount: 1 },
    };

    // 1) Initial bot-dispatched turn (run 0): reported ONLY via durangoDispatch, NOT botThreadTurn.
    const run0 = agentRun({ status: 'done', content: 'Opened chg_62ci2dyvpsf7suikernh.' });
    set({ transcripts: { [threadId]: { messages: [run0] } } });
    putThread(baseThread);
    await tick(0);
    assert.equal(dispatchSent.length, 1);
    assert.equal(botTurnSent.length, 0, 'bot-dispatched initial turn is never double-reported');

    // 2) Person taps Ship button (run 1): leaves background deploy running -> NOT FINISHED YET, then resumes (run 2 continuation) and finishes.
    const run1 = agentRun({ status: 'done', content: 'Landing chg_62ci2dyvpsf7suikernh.' });
    const shipTurn = { runOffset: 1, trigger: 'ship_button', changeId: 'chg_62ci2dyvpsf7suikernh', startedAt: 't1' };
    set({ transcripts: { [threadId]: { messages: [run0, run1, card('pending')] } } });
    putThread({ ...state.threads[0], status: 'done', botThreadTurn: shipTurn, summary: { agentRunCount: 2 } });
    await tick(0);
    assert.equal(dispatchSent.length, 1, 'durangoDispatch ignores non-continuation Ship turn');
    assert.equal(botTurnSent.length, 1);
    assert.equal(botTurnSent[0].trigger, 'ship_button');
    assert.equal(botTurnSent[0].changeId, 'chg_62ci2dyvpsf7suikernh');
    assert.equal(botTurnSent[0].projectName, 'durango');
    assert.equal(botTurnSent[0].workspacePath, '/tmp/ws/fix');
    assert.deepEqual(botTurnSent[0].waiting, ['background command: watch']);
    assert.equal(botTurnSent[0].seq, 3);
    assert.equal(botTurnSent[0].later, undefined);

    const run2 = agentRun({ status: 'done', content: 'Deploys succeeded.', continuation: true });
    set({ transcripts: { [threadId]: { messages: [run0, run1, card('settled'), run2] } } });
    putThread({ ...state.threads[0], status: 'done', summary: { agentRunCount: 3 } });
    await tick(0);
    assert.equal(botTurnSent.length, 2);
    assert.equal(botTurnSent[1].summary, 'Deploys succeeded.');
    assert.equal(botTurnSent[1].later, true);
    assert.equal(botTurnSent[1].seq, 6);

    // 3) Person types directly from phone ("so basically land and cut the desktop release", run 3).
    const run3 = agentRun({ status: 'done', content: 'Landed and released Durango Code 1.0.236.' });
    const personTurn = { runOffset: 3, trigger: 'person', surface: 'iPhone', promptPreview: 'so basically land and cut the desktop release', startedAt: 't2' };
    set({ transcripts: { [threadId]: { messages: [run0, run1, card('settled'), run2, run3] } } });
    putThread({ ...state.threads[0], status: 'done', botThreadTurn: personTurn, summary: { agentRunCount: 4 } });
    await tick(0);
    assert.equal(botTurnSent.length, 3);
    assert.equal(botTurnSent[2].trigger, 'person');
    assert.equal(botTurnSent[2].surface, 'iPhone');
    assert.equal(botTurnSent[2].promptPreview, 'so basically land and cut the desktop release');
    assert.equal(botTurnSent[2].later, undefined);
    assert.equal(botTurnSent[2].seq, 8);
    assert.equal(dispatchSent.length, 1);

    // 4) Bot then sends message_thread follow-up (run 4): reported ONLY via durangoDispatch, NOT botThreadTurn.
    const run4 = agentRun({ status: 'done', content: 'Verified release.' });
    set({ transcripts: { [threadId]: { messages: [run0, run1, card('settled'), run2, run3, run4] } } });
    putThread({
      ...state.threads[0],
      status: 'done',
      durangoDispatch: { id: 'bottask:task_followup', sourceUrl: null, startedAt: 't3', runOffset: 4, followUp: true },
      summary: { agentRunCount: 5 },
    });
    await tick(0);
    assert.equal(dispatchSent.length, 2, 'bot follow-up reports once via durangoDispatch');
    assert.equal(dispatchSent[1].dispatchId, 'bottask:task_followup');
    assert.equal(botTurnSent.length, 3, 'bot follow-up is NOT double-reported via botThreadTurn');

    stop();
  });

  await test('botThreadTurn notices: NEEDS THE PERSON and LOOKS STUCK fire for Ship/person turns without firing on bot-dispatched runs', async () => {
    const dispatchNotices = [];
    const botTurnNotices = [];
    let cards = [];
    let state = { threads: [], transcripts: {} };
    const listeners = new Set();
    const eventListeners = new Set();
    let clock = 2_000_000;
    const timers = [];
    const set = (patch) => {
      const previous = state;
      state = { ...state, ...patch };
      for (const listener of [...listeners]) listener(state, previous);
    };
    const stop = startDurangoDispatchNotices({
      getState: () => state,
      subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
      onTurnEvent: (listener) => (eventListeners.add(listener), () => eventListeners.delete(listener)),
      pendingInput: async () => cards,
      notice: (input) => {
        dispatchNotices.push(input);
        return { ok: true };
      },
      noticeBotTurn: (input) => {
        botTurnNotices.push(input);
        return { ok: true };
      },
      getProjectName: () => 'durango',
      setTimer: (callback, ms) => {
        const timer = { at: clock + ms, callback };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer) => timers.splice(timers.indexOf(timer), 1),
      now: () => clock,
    });
    const flush = async () => {
      for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const tick = async (ms) => {
      const until = clock + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        clock = due.at;
        due.callback();
        await flush();
      }
      clock = until;
      await flush();
    };

    const run0 = agentRun({ id: 'r0', status: 'done', content: 'Done.' });
    const run1 = agentRun({ id: 'r1', status: 'running', startedAt: iso(2_000_000), activities: [] });
    const thread = {
      id: 't1',
      projectId: 'p1',
      title: 'Release desktop',
      status: 'running',
      startedByBot: 'durango-bots',
      startedByBotId: 'bot_1',
      startedByBotDispatchId: 'bottask:task_0',
      durangoDispatch: { id: 'bottask:task_0', sourceUrl: null, startedAt: 'x', reportedAt: 'x', reportedSeq: 2 },
      botThreadTurn: { runOffset: 1, trigger: 'ship_button', changeId: 'chg_62ci2dyvpsf7suikernh', startedAt: 'x' },
      summary: { agentRunCount: 2 },
    };
    assert.deepEqual(botThreadTurnLiveRunAt(thread, [run0, run1]), { run: run1, position: 1 });
    assert.equal(durangoDispatchLiveRunAt(thread, [run0, run1]), null, 'disjoint from durangoDispatch');
    set({ threads: [thread], transcripts: { t1: { messages: [run0, run1] } } });
    await flush();

    // Approval prompt -> NEEDS THE PERSON via noticeBotTurn (not dispatch notice).
    cards = [approvalCard({ requestId: 'req-ship' })];
    for (const listener of [...eventListeners]) listener({ threadId: 't1', type: 'user-input' });
    await flush();
    assert.equal(dispatchNotices.length, 0);
    assert.equal(botTurnNotices.length, 1);
    assert.equal(botTurnNotices[0].trigger, 'ship_button');
    assert.equal(botTurnNotices[0].kind, 'input');
    assert.equal(botTurnNotices[0].seq, 4);

    // Clear approval and go quiet for 15 min -> LOOKS STUCK via noticeBotTurn.
    cards = [];
    for (const listener of [...eventListeners]) listener({ threadId: 't1', type: 'chunk' });
    await flush();
    await tick(DISPATCH_STUCK_AFTER_MS + 60_000);
    assert.equal(dispatchNotices.length, 0);
    assert.equal(botTurnNotices.length, 2);
    assert.equal(botTurnNotices[1].kind, 'stuck');
    assert.equal(botTurnNotices[1].seq, 4);
    stop();
  });

  await test('durangoClient: reportBotThreadTurn and noticeBotThreadTurn post to /api/v1/code/bots/threads/*', async () => {
    server.on('POST', '/api/v1/code/bots/threads/report', (_req, body) => {
      assert.equal(body.threadId, 't_9');
      assert.equal(body.trigger, 'ship_button');
      assert.equal(body.seq, 4);
      return { json: { ok: true } };
    });
    server.on('POST', '/api/v1/code/bots/threads/notice', (_req, body) => {
      assert.equal(body.threadId, 't_9');
      assert.equal(body.notice.kind, 'input');
      return { json: { ok: true, stale: true } };
    });
    assert.deepEqual(await client.reportBotThreadTurn({ machineId: 'm1', botId: 'b1', threadId: 't_9', trigger: 'ship_button', outcome: 'finished', summary: 'Shipped.', seq: 4 }), { ok: true });
    assert.deepEqual(await client.noticeBotThreadTurn({ machineId: 'm1', botId: 'b1', threadId: 't_9', trigger: 'ship_button', notice: { kind: 'input', key: 'k', seq: 4, detail: 'd' } }), { ok: true, stale: true });
  });

  await test('botThreadTurn: queued follow-up preserves an unreported earlier turn for retry even while the newer turn is still running', async () => {
    const botTurnSent = [];
    let failFirstTurnOnce = true;
    let state = { threads: [], transcripts: {} };
    const listeners = new Set();
    let clock = 0;
    const timers = [];
    const set = (patch) => {
      const previous = state;
      state = { ...state, ...patch };
      for (const listener of [...listeners]) listener(state, previous);
    };
    const putThread = (next) => set({ threads: [...state.threads.filter((t) => t.id !== next.id), next] });
    const stop = startDurangoDispatchReporter({
      getState: () => state,
      subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
      ensureTranscript: async () => null,
      settle: async () => ({ ok: true }),
      markReported: () => {},
      settleBotTurn: async (input) => {
        botTurnSent.push(input);
        if (input.seq === 4 && failFirstTurnOnce) {
          failFirstTurnOnce = false;
          return { ok: false, retry: true };
        }
        return { ok: true };
      },
      markBotTurnReported: (threadId, runOffset, reported, seqBase) => {
        const current = state.threads.find((t) => t.id === threadId);
        if (!current) return;
        const patch = applyBotThreadTurnReported(current, runOffset, reported, seqBase);
        if (patch) putThread({ ...current, ...patch });
      },
      setTimer: (callback, ms) => {
        const timer = { at: clock + ms, callback };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer) => timers.splice(timers.indexOf(timer), 1),
      now: () => clock,
      retryMs: 1_000,
    });
    const tick = async (ms = 0) => {
      clock += ms;
      for (const timer of timers.filter((t) => t.at <= clock)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.callback();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    const run0 = agentRun({ status: 'done', content: 'Bot initial.' });
    const run1 = agentRun({ status: 'done', content: 'Turn 1 done.' });
    const run2Running = agentRun({ status: 'running', content: '' });
    const t0 = {
      id: 't_queue',
      projectId: 'p1',
      title: 'Queued test',
      status: 'done',
      startedByBot: 'durango-bots',
      startedByBotId: 'bot_1',
      durangoDispatch: { id: 'bottask:t0', sourceUrl: null, startedAt: 't0', reportedAt: 't0', reportedSeq: 2 },
      botThreadTurn: { runOffset: 1, trigger: 'person', surface: 'desktop', promptPreview: 'first', startedAt: 't1' },
      summary: { agentRunCount: 2 },
    };
    set({ transcripts: { t_queue: { messages: [run0, run1] } } });
    putThread(t0);
    await tick(0);
    // First attempt of turn 1 failed with retry: true.
    assert.equal(botTurnSent.length, 1);
    assert.equal(botTurnSent[0].seq, 4);

    // Queued turn 2 starts immediately before turn 1's retry fires.
    const stamped2 = stampNextBotThreadTurn(state.threads[0], {
      runOffset: 2,
      trigger: 'person',
      surface: 'desktop',
      promptPreview: 'second',
      startedAt: 't2',
    });
    assert.equal(stamped2.pendingBotThreadTurns?.length, 1, 'unreported turn 1 moved to pendingBotThreadTurns');
    set({ transcripts: { t_queue: { messages: [run0, run1, run2Running] } } });
    putThread({ ...state.threads[0], status: 'running', ...stamped2, summary: { agentRunCount: 3 } });

    // Retry fires while turn 2 is STILL running: turn 1 delivers and prunes from pendingBotThreadTurns.
    await tick(1_000);
    assert.equal(botTurnSent.length, 2);
    assert.equal(botTurnSent[1].seq, 4);
    assert.equal(botTurnSent[1].summary, 'Turn 1 done.');
    assert.equal(state.threads[0].pendingBotThreadTurns, undefined, 'delivered pending turn is pruned');

    // Turn 2 finishes and reports cleanly.
    const run2Done = agentRun({ status: 'done', content: 'Turn 2 done.' });
    set({ transcripts: { t_queue: { messages: [run0, run1, run2Done] } } });
    putThread({ ...state.threads[0], status: 'done', summary: { agentRunCount: 3 } });
    await tick(0);
    assert.equal(botTurnSent.length, 3);
    assert.equal(botTurnSent[2].seq, 6);
    assert.equal(botTurnSent[2].summary, 'Turn 2 done.');
    stop();
  });

  await test('botThreadTurn: editing an earlier message advances seqBase so replacement turns and notices never reuse seq', () => {
    const run0 = agentRun({ status: 'done', content: 'Bot initial.' });
    const run1 = agentRun({ status: 'done', content: 'Old turn 1.' });
    const run2 = agentRun({ status: 'done', content: 'Old turn 2.' });
    const run3 = agentRun({ status: 'done', content: 'Old turn 3.' });
    // Before edit: 4 runs, turn at runOffset 3 reported seq 8.
    const beforeEdit = {
      status: 'done',
      startedByBot: 'durango-bots',
      startedByBotId: 'bot_1',
      botThreadTurn: { runOffset: 3, trigger: 'person', startedAt: 't3', reportedAt: 't3', reportedSeq: 8 },
    };
    assert.equal(botThreadTurnOutcome(beforeEdit, [run0, run1, run2, run3]), null);

    // Edit truncates from 4 runs back to 1 run -> seqBase becomes 3, truncated turn cleared.
    const afterEdit = { ...beforeEdit, ...botThreadTurnStateAfterEdit(beforeEdit, 4, 1) };
    assert.equal(afterEdit.botThreadTurnSeqBase, 3);
    assert.equal(afterEdit.botThreadTurn, undefined);

    // Replacement turn at runOffset 1 gets seqBase 3 -> seq = 2 * (1 + 3 + 1) = 10 (> 8).
    const stamped = stampNextBotThreadTurn(afterEdit, { runOffset: 1, trigger: 'person', startedAt: 't4' });
    const threadAfterReplacement = { ...afterEdit, ...stamped };
    const replacementRun = agentRun({ status: 'done', content: 'Edited turn result.' });
    assert.deepEqual(botThreadTurnOutcome(threadAfterReplacement, [run0, replacementRun]), {
      outcome: 'finished',
      summary: 'Edited turn result.',
      seq: 10,
    });
    assert.equal(botThreadTurnReportSeq(1, false, threadAfterReplacement.botThreadTurn.seqBase), 10);
    assert.equal(durangoDispatchHasNewRuns({ ...threadAfterReplacement.botThreadTurn, reportedAt: 't4', reportedSeq: 10 }, 2), false);

    // A second edit truncating from 2 runs back to 1 run advances seqBase to 4 -> next seq = 12 (> 10).
    const afterSecondEdit = {
      ...threadAfterReplacement,
      botThreadTurn: { ...threadAfterReplacement.botThreadTurn, reportedAt: 't4', reportedSeq: 10 },
    };
    const nextEditState = botThreadTurnStateAfterEdit(afterSecondEdit, 2, 1);
    assert.equal(nextEditState.botThreadTurnSeqBase, 4);
    assert.equal(botThreadTurnReportSeq(1, false, nextEditState.botThreadTurnSeqBase), 12);
  });

  await test('botThreadTurnOutcome compacts file:// links and includes read_thread pointer when trimmed', () => {
    const longMiddle = Array.from({ length: 120 }, (_, i) => `- Checked [durangoDispatch.ts](file:///Users/me/durango/code/src/app/durangoDispatch.ts#L${i + 1}) and details ${'x'.repeat(60)}`).join('\n');
    const thread = {
      id: 'thread_ship_compact',
      status: 'done',
      startedByBot: 'durango-bots',
      startedByBotId: 'bot_1',
      durangoWorkspace: { path: '/Users/me/durango' },
      botThreadTurn: { runOffset: 1, trigger: 'ship_button', changeId: 'chg_1', startedAt: 't1' },
    };
    const runs = [
      agentRun({ status: 'done', content: 'Initial bot run.' }),
      agentRun({ status: 'done', content: `OPENING\n${longMiddle}\nCLOSING` }),
    ];
    const outcome = botThreadTurnOutcome(thread, runs);
    assert.equal(outcome?.outcome, 'finished');
    assert.ok(!outcome.summary.includes('file:///'), 'file:// links compacted on botThreadTurnOutcome');
    assert.match(outcome.summary, /code\/src\/app\/durangoDispatch\.ts:1\b/);
    assert.match(outcome.summary, /full report is in thread thread_ship_compact; call read_thread to read it in full/);
  });

  await test('realtime subscription switches dispatch worker to waitMs: 0 + interruptible sweep, wakes active heartbeats on wake(), and reverts to 25s long-poll on disconnect', async () => {
    let realtimeSubscribed = true;
    let stopOnNextBeat = false;
    const claimWaitArgs = [];
    server.always('POST', '/api/v1/code/machines', () => ({ json: { ok: true } }));
    server.always('POST', '/api/v1/code/dispatches/claim', (_req, body) => {
      claimWaitArgs.push(body.waitMs);
      if (claimWaitArgs.length === 2) return { json: { dispatch: dispatchWire({ id: 'disp_rt_1' }) } };
      return { json: { dispatch: null } };
    });
    server.always('POST', '/api/v1/code/dispatches/disp_rt_1', (_req, body) => {
      if (stopOnNextBeat && body.status === 'running') {
        return { status: 409, json: durangoErrorBody('Stopped from chat', 'stop_requested') };
      }
      return { json: { ok: true } };
    });

    const { worker, calls } = makeWorker({
      heartbeatMs: 60_000,
      deps: {
        isRealtimeSubscribed: () => realtimeSubscribed,
        realtimeSweepMs: 45_000,
        stopRun: async (threadId) => {
          calls.stops.push(threadId);
          return { ok: true };
        },
        sleep: (ms, signal) =>
          new Promise((resolve) => {
            calls.sleeps.push(ms);
            if (signal?.aborted) return resolve();
            const timer = setTimeout(resolve, 60_000);
            signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              resolve();
            }, { once: true });
          }),
      },
    });
    worker.configure({ settings: { enabled: true }, projects });
    worker.accountChanged(true);

    // First claim uses waitMs: 0, gets null, enters 45s realtime safety sweep.
    await waitUntil(() => calls.sleeps.length === 1, 'entered realtime sweep');
    assert.equal(claimWaitArgs[0], 0, 'fast claim (waitMs: 0) while realtime-subscribed');
    assert.equal(calls.sleeps[0], 45_000, 'sleeps 45s safety/presence sweep');

    // wake() interrupts the 45s sweep immediately and claims disp_rt_1.
    worker.wake();
    await waitUntil(() => reports('disp_rt_1').some((r) => r.status === 'running'), 'disp_rt_1 started');
    assert.equal(claimWaitArgs[1], 0);
    assert.equal(worker.getState().running.length, 1);

    // wake() while a run is active triggers an immediate watchRun heartbeat (without waiting 60s), delivering stop_requested!
    stopOnNextBeat = true;
    worker.wake();
    await waitUntil(() => calls.stops.length === 1 && worker.getState().running.length === 0, 'wake triggered immediate stop heartbeat');
    assert.deepEqual(calls.stops, ['thread-1']);
    assert.ok(reports('disp_rt_1').some((r) => r.status === 'cancelled'));

    // Wait for next idle sweep, then drop realtime and wake -> reverts immediately to 25s long-poll.
    await waitUntil(() => calls.sleeps.length >= 2, 'idle after run cancelled');
    const beforeDisconnect = claimWaitArgs.length;
    realtimeSubscribed = false;
    worker.wake();
    await waitUntil(() => claimWaitArgs.length > beforeDisconnect, 'claim after disconnect');
    assert.equal(claimWaitArgs[beforeDisconnect], 25_000, 'reverts immediately to 25s long-poll on disconnect');
    worker.stop();
    await worker.idle();
  });

} finally {
  await server.close();
  await fs.rm(testRoot, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`${failures} test(s) failed`);
  process.exit(1);
}
console.log('durango dispatch + tasks: all tests passed');
