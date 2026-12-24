import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { checkDisconnectedCodexTurn } from '../src/main/codex-delivery.js';
import { createCodexSuggestions } from '../src/main/codex-suggestions.js';
import { codexSkillCommands, resolveCodexInputs } from '../src/main/codex-inputs.js';
import { createCodexMcpRuntime } from '../src/main/codex-mcp-runtime.js';

import {
  CodexAppServerClient,
  createCodexAppServerManager,
} from '../src/main/codex-app-server-manager.js';

const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeChild extends EventEmitter {
  exitCode = null;
  signalCode = null;
  stderr = new EventEmitter();

  kill(signal = 'SIGTERM') {
    if (this.exitCode !== null || this.signalCode !== null) return false;
    this.signalCode = signal;
    queueMicrotask(() => {
      this.emit('exit', null, signal);
      this.emit('close', null, signal);
    });
    return true;
  }
}

{
  const calls = [];
  let releases = 0;
  const manager = {
    snapshot: () => ({ endpoint: 'warm' }),
    acquire: async () => {
      const child = new FakeChild();
      child.stdout = new EventEmitter();
      child.stdin = { write(line) {
        const { method, id } = JSON.parse(line);
        calls.push(method);
        const result = method === 'thread/turns/list' ? {
          data: [{ status: 'inProgress', items: [{ type: 'userMessage', clientId: 'receipt' }] }],
        } : {};
        if (id) queueMicrotask(() => child.stdout.emit('data', JSON.stringify({ id, result }) + '\n'));
      } };
      return { child, persistent: true, endpoint: 'warm', release: () => releases++ };
    },
  };
  const delivery = { threadId: 'T', clientUserMessageId: 'receipt' };
  assert.match(await checkDisconnectedCodexTurn(manager, 'retired', delivery, '1'), /could not confirm/);
  assert.match(await checkDisconnectedCodexTurn(manager, 'warm', delivery, '1'), /may still be working/);
  assert.deepEqual(calls, ['initialize', 'initialized', 'thread/turns/list']);
  assert.equal(releases, 1);
}

const createHarness = ({
  ready = true,
  connect = true,
  idleTimeoutMs = 1000,
  maxClients = 100,
  maxConnectFailures = 2,
  terminateGate = null,
} = {}) => {
  const servers = [];
  const clients = [];
  let endpointNumber = 0;
  const manager = createCodexAppServerManager({
    spawnServer: () => {
      const child = new FakeChild();
      servers.push(child);
      queueMicrotask(() => {
        if (ready) {
          child.stderr.emit(
            'data',
            Buffer.from(`codex app-server\n  listening on: ws://127.0.0.1:${5000 + ++endpointNumber}\n`)
          );
        }
      });
      return child;
    },
    connectClient: async (...args) => {
      const shouldConnect = typeof connect === 'function' ? await connect(...args) : connect;
      if (!shouldConnect) throw new Error('connection failed');
      const child = new FakeChild();
      clients.push(child);
      return child;
    },
    terminateServer: async (child) => {
      if (terminateGate) await terminateGate;
      child.kill('SIGTERM');
      await delay();
    },
    startupTimeoutMs: 20,
    connectTimeoutMs: 20,
    idleTimeoutMs,
    maxClients,
    maxConnectFailures,
    logger: { warn: () => {} },
  });
  return { manager, servers, clients };
};

{
  const socket = new EventTarget();
  socket.readyState = 1;
  socket.closeCalls = 0;
  socket.close = () => {
    socket.closeCalls += 1;
  };
  socket.send = () => {};
  let abortCalls = 0;
  const client = new CodexAppServerClient(socket, {
    abortTransport: () => {
      abortCalls += 1;
    },
  });
  const exited = new Promise((resolve) => client.once('exit', resolve));
  assert.equal(client.kill('SIGTERM'), true);
  assert.equal(socket.closeCalls, 1, 'SIGTERM should request a graceful WebSocket close');
  assert.equal(client.kill('SIGKILL'), true);
  await exited;
  assert.equal(abortCalls, 1, 'SIGKILL must abort the underlying WebSocket transport');
  assert.equal(client.signalCode, 'SIGKILL');
  assert.equal(client.closed, true, 'forced termination must settle child shutdown immediately');
}

{
  const { manager, servers, clients } = createHarness();
  const [first, second] = await Promise.all([manager.acquire(), manager.acquire()]);
  assert.equal(servers.length, 1, 'concurrent clients must share one server startup');
  assert.equal(clients.length, 2, 'each run must keep an isolated protocol connection');
  assert.equal(first.persistent, true);
  assert.equal(second.persistent, true);
  assert.equal(first.endpoint, second.endpoint);
  assert.notEqual(first.child, second.child);
  assert.deepEqual(manager.snapshot(), {
    permanentlyStopped: false,
    running: true,
    starting: false,
    activeClients: 2,
    clientsSinceStart: 2,
    endpoint: 'ws://127.0.0.1:5001',
  });
  first.release();
  first.release();
  second.release();
  assert.equal(manager.snapshot().activeClients, 0, 'leases must release exactly once');
  await manager.shutdown();
}

{
  const { manager, servers } = createHarness();
  const first = await manager.acquire();
  const firstEndpoint = first.endpoint;
  servers[0].exitCode = 1;
  servers[0].emit('exit', 1, null);
  first.release();

  const second = await manager.acquire();
  assert.equal(servers.length, 2, 'a crashed server must be restarted on the next client');
  assert.notEqual(second.endpoint, firstEndpoint, 'restart must use a fresh endpoint');
  second.release();
  await manager.shutdown();
}

{
  const { manager, servers } = createHarness({ maxClients: 2 });
  const first = await manager.acquire();
  const second = await manager.acquire();
  first.release();
  second.release();
  await delay(10);
  assert.equal(manager.snapshot().running, false, 'the client cap must recycle an idle server');

  const third = await manager.acquire();
  assert.equal(servers.length, 2, 'work after a bounded recycle must lazily start a new server');
  third.release();
  await manager.shutdown();
}

{
  let releaseTermination;
  const terminateGate = new Promise((resolve) => {
    releaseTermination = resolve;
  });
  const { manager, servers } = createHarness({ terminateGate });
  const first = await manager.acquire();
  first.release();
  const recycle = manager.recycle();
  const left = manager.acquire();
  const right = manager.acquire();
  await delay();
  assert.equal(servers.length, 1, 'acquires must wait while the old server is recycling');
  releaseTermination();
  const [leftLease, rightLease] = await Promise.all([left, right]);
  await recycle;
  assert.equal(servers.length, 2, 'recycle waiters must share one replacement startup');
  assert.equal(leftLease.persistent, true);
  assert.equal(rightLease.persistent, true);
  assert.equal(leftLease.endpoint, rightLease.endpoint);
  leftLease.release();
  rightLease.release();
  await manager.shutdown();
}

{
  const { manager, servers } = createHarness({ ready: false });
  const lease = await manager.acquire();
  assert.equal(lease.persistent, false, 'startup failure must fall back to direct app-server');
  assert.equal(servers.length, 1);
  assert.equal(manager.snapshot().running, false);
  await manager.shutdown();
}

{
  let connectionAttempts = 0;
  const { manager, servers } = createHarness({
    connect: () => {
      connectionAttempts += 1;
      return connectionAttempts > 2;
    },
    idleTimeoutMs: 60_000,
  });
  const first = await manager.acquire();
  assert.equal(first.persistent, false, 'connection failure must fall back to direct app-server');
  assert.equal(servers.length, 1);
  assert.equal(manager.snapshot().running, true, 'one transient failure may retain the server');

  const second = await manager.acquire();
  assert.equal(second.persistent, false, 'a repeated failure must keep the direct fallback');
  assert.equal(manager.snapshot().activeClients, 0);
  assert.equal(manager.snapshot().running, false, 'repeated failures must recycle the bad endpoint');
  assert.equal(servers[0].signalCode, 'SIGTERM', 'the unusable server must be terminated');

  const third = await manager.acquire();
  assert.equal(third.persistent, true, 'the next turn must use a fresh persistent server');
  assert.equal(servers.length, 2, 'the recycled endpoint must not be retried');
  third.release();
  await manager.shutdown();
}

{
  let connectionAttempts = 0;
  const { manager, servers } = createHarness({
    connect: () => {
      connectionAttempts += 1;
      return connectionAttempts === 1 || connectionAttempts >= 4;
    },
    idleTimeoutMs: 60_000,
  });
  const active = await manager.acquire();
  assert.equal(active.persistent, true);
  assert.equal((await manager.acquire()).persistent, false);
  assert.equal((await manager.acquire()).persistent, false);
  assert.equal(manager.snapshot().running, true, 'recycling must wait for active clients');
  assert.equal(servers[0].signalCode, null, 'active clients must not be interrupted');

  const invalidated = await manager.acquire();
  assert.equal(invalidated.persistent, false, 'an invalidated endpoint must not be retried');
  assert.equal(connectionAttempts, 3);

  active.release();
  await delay(10);
  assert.equal(manager.snapshot().running, false, 'an invalidated server must recycle when idle');
  const replacement = await manager.acquire();
  assert.equal(replacement.persistent, true);
  assert.equal(servers.length, 2);
  replacement.release();
  await manager.shutdown();
}

{
  const { manager, servers } = createHarness({ idleTimeoutMs: 60_000 });
  const active = await manager.acquire();
  assert.equal(active.persistent, true);
  assert.equal(servers.length, 1);

  // Recycling while a turn is running must drain instead of killing the active turn.
  await manager.recycle();
  assert.equal(servers[0].signalCode, null, 'recycle must not kill a server with active clients');
  assert.equal(manager.snapshot().running, true);
  assert.equal(manager.snapshot().activeClients, 1);

  // New turns while draining must avoid the retiring server.
  const duringDrain = await manager.acquire();
  assert.equal(duringDrain.persistent, false, 'new clients must not reuse a retiring server');
  assert.equal(servers.length, 1);

  // Once active clients finish, the retiring server shuts down and the next turn gets a fresh one.
  active.release();
  await delay(10);
  assert.equal(servers[0].signalCode, 'SIGTERM', 'retiring server must shut down once idle');
  assert.equal(manager.snapshot().running, false);

  const fresh = await manager.acquire();
  assert.equal(fresh.persistent, true);
  assert.equal(servers.length, 2);
  fresh.release();
  await manager.shutdown();
}

{
  const { manager, servers } = createHarness({ idleTimeoutMs: 60_000 });
  const prior = await manager.acquire();
  prior.rememberSession('saved-thread');
  prior.release();
  const other = await manager.acquire();
  manager.releaseWriterWhenIdle('saved-thread');
  await delay(10);
  assert.equal(servers[0].signalCode, null, 'an unrelated turn must finish first');
  other.release();
  await delay(10);
  assert.equal(servers[0].signalCode, 'SIGTERM', 'release the writer without waiting for idle timeout');
  const fresh = await manager.acquire();
  fresh.release();
  manager.releaseWriterWhenIdle('saved-thread');
  await delay(10);
  assert.equal(servers[1].signalCode, null, 'writer ownership must not leak across servers');
  await manager.shutdown();
}

{
  let releaseConnect;
  const connectGate = new Promise((resolve) => {
    releaseConnect = resolve;
  });
  let connectCount = 0;
  const { manager, servers } = createHarness({
    idleTimeoutMs: 60_000,
    connect: async () => {
      connectCount += 1;
      if (connectCount === 2) await connectGate;
      return true;
    },
  });
  const active = await manager.acquire();
  const inFlight = manager.acquire();
  await delay();
  await manager.recycle();
  releaseConnect();
  const late = await inFlight;
  assert.equal(late.persistent, false, 'a connection completing after recycle must not attach to a retiring server');
  assert.equal(servers[0].signalCode, null, 'the existing active client must remain connected');
  active.release();
  await delay(10);
  assert.equal(servers[0].signalCode, 'SIGTERM');
  await manager.shutdown();
}

{
  const { manager, servers } = createHarness();
  const lease = await manager.acquire();
  lease.release();
  await manager.shutdown();
  const afterShutdown = await manager.acquire();
  assert.equal(afterShutdown.persistent, false, 'shutdown must permanently disable restarts');
  assert.equal(servers.length, 1);
}

{
  const { manager, servers } = createHarness({ idleTimeoutMs: 5 });
  const lease = await manager.acquire();
  lease.release();
  await delay(15);
  assert.equal(servers.length, 1);
  assert.equal(manager.snapshot().running, false, 'an unused server must release its memory');
  await manager.shutdown();
}

console.log('Codex app-server manager tests passed.');

// Settings borrow their own client, never another turn's request stream.
const mcpHarness = ({ auth = 'notLoggedIn', url = 'https://login.example/auth?state=private', success = true, hang = false } = {}) => {
  const calls = [];
  const opened = [];
  let released = 0;
  const child = new FakeChild();
  child.stdout = new EventEmitter();
  const send = (message) => {
    const line = JSON.stringify(message) + '\n';
    child.stdout.emit('data', Buffer.from(line.slice(0, 8)));
    child.stdout.emit('data', Buffer.from(line.slice(8)));
  };
  const completed = (params) => send({
    method: 'mcpServer/oauthLogin/completed',
    params: { name: 'sample', loginId: 'attempt', threadId: null, success, ...params },
  });
  const server = {
    name: 'sample',
    httpUrl: 'https://user:private@mcp.example/path?token=private',
    authStatus: auth,
    environmentId: 'local',
    tools: { read: { description: 'private' } },
    runtimeStatus: null,
  };
  child.stdin = { write(raw) {
    const { id, method, params } = JSON.parse(raw);
    calls.push(method);
    if (id === undefined || hang) return;
    if (method === 'mcpServerStatus/list') {
      assert.equal(params.detail, 'toolsAndAuthOnly');
      if (!params.cursor) send({ id, result: { nextCursor: 'next', data: [{ name: 'other', toolsError: 'private' }] } });
      else send({ id, result: { data: [server], nextCursor: null } });
    } else if (method === 'mcpServer/oauth/login') {
      assert.deepEqual(params, { name: 'sample', environmentId: 'local', timeoutSecs: 1 });
      completed({ loginId: 'other-attempt', success: !success });
      send({ id, result: { authorizationUrl: url, loginId: 'attempt' } });
    } else send({ id, result: {} });
  } };
  const runtime = createCodexMcpRuntime({
    version: '1.0.0', requestMs: 30, loginMs: 100,
    manager: { acquire: async () => ({ child, release: () => { released++; } }) },
    openExternal: (link) => {
      opened.push(link);
      completed({ threadId: 'other-thread', success: !success });
      completed({ name: 'other', success: !success });
      completed({});
    },
  });
  return { runtime, calls, opened, child, released: () => released };
};

const signIn = { action: 'login', name: 'sample', environmentId: 'local', origin: 'https://mcp.example' };
{
  const { runtime, calls, opened, child, released } = mcpHarness();
  const listing = await runtime({ action: 'list' });
  assert.equal(listing.ok, true);
  assert.equal(listing.servers.length, 2);
  assert.equal(listing.servers[0].toolCount, null);
  assert.equal(listing.servers[1].status, null, 'a catalog is not a live connection');
  assert.equal(listing.servers[1].toolCount, 1);
  assert.equal(listing.servers[1].origin, signIn.origin);
  assert.doesNotMatch(JSON.stringify(listing), /private/);
  assert.equal(opened.length, 0);
  assert.ok(!calls.includes('mcpServer/oauth/login'));
  assert.equal((await runtime({ ...signIn, origin: 'https://another.example' })).ok, false);
  assert.ok(!calls.includes('mcpServer/oauth/login'));
  const inFlight = runtime(signIn);
  assert.equal((await runtime(signIn)).ok, false);
  const signedIn = await inFlight;
  assert.equal(signedIn.ok, true);
  assert.doesNotMatch(JSON.stringify(signedIn), /private/);
  assert.equal(opened.length, 1);
  assert.ok(calls.includes('config/mcpServer/reload'));
  assert.equal(released(), 3);
  assert.equal(child.stdout.listenerCount('data'), 0);
  assert.equal(child.listenerCount('close'), 0);
}
{
  const { runtime, calls, opened } = mcpHarness({ auth: 'unsupported' });
  assert.match((await runtime(signIn)).error, /does not support OAuth/);
  assert.equal((await runtime({ action: 'reload' })).ok, true);
  assert.ok(calls.includes('config/mcpServer/reload'));
  assert.ok(!calls.includes('mcpServer/oauth/login'));
  assert.equal(opened.length, 0);
}
for (const url of ['file:///path', 'http://login.example/', 'https://user:private@login.example/']) {
  const { runtime, calls, opened } = mcpHarness({ url });
  assert.equal((await runtime(signIn)).ok, false);
  assert.equal(opened.length, 0);
  assert.ok(!calls.includes('config/mcpServer/reload'));
}
{
  const { runtime, calls, released } = mcpHarness({ success: false });
  assert.equal((await runtime(signIn)).ok, false);
  assert.ok(!calls.includes('config/mcpServer/reload'));
  assert.equal(released(), 1);
}
{
  const { runtime, released } = mcpHarness({ hang: true });
  const controller = new AbortController();
  const running = runtime(signIn, controller.signal);
  await delay();
  controller.abort();
  assert.equal((await running).ok, false);
  assert.equal((await runtime({ action: 'list' })).ok, false);
  assert.equal(released(), 2);
}
console.log('Codex MCP runtime tests passed.');

{
  const skills = { data: [{ skills: [
    { name: 'build', enabled: true, scope: 'user', path: '/user/build/SKILL.md' },
    { name: 'build', enabled: true, scope: 'repo', path: '/repo/build/SKILL.md', description: 'Build project' },
    { name: 'off', enabled: false, scope: 'repo', path: '/repo/off/SKILL.md' },
  ] }] };
  assert.deepEqual(codexSkillCommands(skills), [{ name: 'build', description: 'Build project', argumentHint: '' }]);
  assert.equal(codexSkillCommands(undefined), null);
  const calls = [];
  const resolve = (text) => resolveCodexInputs(text, '/repo', 'session', async (method, params) => {
    calls.push([method, params]);
    if (method === 'skills/list') return { result: skills };
    if (method === 'app/installed') return { result: { apps: [
      { id: 'calendar', runtimeName: 'Calendar', enabled: true, callable: true },
      { id: 'blocked', enabled: true, callable: false },
    ] } };
    if (method === 'plugin/installed') return { result: { marketplaces: [{ plugins: [
      { id: 'docs@curated', name: 'Docs', installed: true, enabled: true },
      { id: 'unknown', name: 'Ignored', installed: false, enabled: true },
    ] }] } };
    throw new Error('unsupported');
  });
  assert.deepEqual(await resolveCodexInputs('$build', '/repo', 'session', async () => { throw new Error('unsupported'); }), []);
  assert.equal(resolve('ordinary prompt @thread /build $42'), null);
  assert.equal(calls.length, 0);
  assert.deepEqual(await resolve('/BUILD try $build $off $unlisted'), [
    { type: 'skill', name: 'build', path: '/repo/build/SKILL.md' },
  ]);
  assert.deepEqual(calls[0], ['skills/list', { cwds: ['/repo'] }]);
  assert.deepEqual(await resolve('[$x](app://calendar) [$x](app://blocked) [@x](plugin://unknown) [@Docs](plugin://docs@curated)'), [
    { type: 'mention', name: 'Calendar', path: 'app://calendar' },
    { type: 'mention', name: 'Docs', path: 'plugin://docs@curated' },
  ]);
}

{
  const messages = [];
  const published = [];
  let released = 0;
  let reply = { sourceTurnId: 'turn', text: '  Keep going  ' };
  const manager = {
    async acquire() {
      const child = new FakeChild();
      child.stdout = new EventEmitter();
      child.stdin = { write(line) {
        const msg = JSON.parse(line);
        messages.push(msg);
        if (msg.method === 'initialize' || (msg.method === 'thread/sample' && reply)) {
          const result = msg.method === 'initialize' ? {} : reply;
          queueMicrotask(() => child.stdout.emit('data', JSON.stringify({ id: msg.id, result }) + '\n'));
        }
      } };
      return { child, endpoint: 'warm', release: () => { released++; } };
    },
  };
  const predictions = createCodexSuggestions({ manager, requestMs: 250, version: '1' });
  const options = {
    threadId: 'local', runId: 'run', sessionId: 'session', turnId: 'turn', endpoint: 'warm',
    publish: (value) => published.push(value),
  };
  await predictions.start(options);
  assert.deepEqual(published, ['Keep going']);
  assert.deepEqual(messages.map((m) => m.method), ['initialize', 'initialized', 'thread/sample']);
  const sample = messages.at(-1);
  assert.equal(sample.params.expectedTurnId, 'turn');
  assert.equal(sample.params.model, undefined, 'inherit the latest model from the loaded thread');
  assert.equal(sample.params.disableMcp, true);
  reply = { sourceTurnId: 'old', text: 'stale' };
  await predictions.start(options);
  reply = { sourceTurnId: 'turn', text: '/goal proceed' };
  await predictions.start(options);
  reply = null;
  const active = predictions.start(options);
  await delay(0);
  predictions.cancel('local', 'other');
  assert.equal(messages.at(-1).method, 'thread/sample');
  predictions.cancel('local');
  await active;
  assert.equal(messages.at(-1).method, 'thread/sample/cancel');
  assert.equal(messages.at(-1).params.requestId, messages.at(-2).id);
  assert.deepEqual(published, ['Keep going']);
  assert.equal(released, 4);
  const before = messages.length;
  await predictions.start({ ...options, endpoint: 'different' });
  assert.equal(messages.length, before);
  assert.equal(released, 5);
}
