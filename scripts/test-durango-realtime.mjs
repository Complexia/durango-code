// Shared main-process realtime wakeup client (src/main/durango-realtime.js):
// grant validation, demand-driven idle mode, fake-WebSocket handshake, topic
// filtering, since replay, event/resync wake dispatch, ping/pong watchdog,
// seamless overlap token rotation, 4001/401/409 revocation, suspend/resume,
// dynamic consumer subscriptions, and exponential backoff with healthy reset.
//
//   node --no-warnings scripts/test-durango-realtime.mjs
import assert from 'node:assert/strict';

import {
  REALTIME_PROTOCOL,
  createDurangoRealtimeClient,
  validateRealtimeGrant,
} from '../src/main/durango-realtime.js';

let failures = 0;
const liveClients = new Set();
const test = async (name, fn) => {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`not ok - ${name}`);
    console.error(error);
  } finally {
    for (const client of liveClients) client.stop();
    liveClients.clear();
  }
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, label, timeoutMs = 3_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(2);
  }
};

class FakeWebSocket {
  constructor(url, protocols, { protocol = REALTIME_PROTOCOL } = {}) {
    this.url = url;
    this.protocols = protocols;
    this.protocol = protocol;
    this.readyState = 1;
    this.sent = [];
    this.closed = false;
    this.closeArgs = null;
    this.destroyed = false;
    this._listeners = new Map();
  }
  addEventListener(type, fn) {
    const list = this._listeners.get(type) ?? [];
    list.push(fn);
    this._listeners.set(type, list);
  }
  _emit(type, event) {
    for (const fn of [...(this._listeners.get(type) ?? [])]) fn(event);
  }
  send(data) {
    if (this.closed) throw new Error('socket closed');
    this.sent.push(data === "ping" ? { type: "ping" } : JSON.parse(data));
  }
  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.closeArgs = { code, reason };
    this._emit('close', { code, reason });
  }
  serverSend(frame) {
    this._emit('message', { data: typeof frame === 'string' ? frame : JSON.stringify(frame) });
  }
  serverClose(code = 1006, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this._emit('close', { code, reason });
  }
}

const makeHarness = (overrides = {}) => {
  const sockets = [];
  const tokenRequests = [];
  const states = [];
  let revocations = 0;
  let clock = 1_000_000;
  const world = {
    online: true,
    packaged: false,
    session: { token: 'desktop-sess', user: { id: 'user_42' } },
    grantStatus: 200,
    grantSeq: 0,
    grantOverrides: {},
    wsProtocol: REALTIME_PROTOCOL,
    grantHandler: null,
  };
  const client = createDurangoRealtimeClient({
    readSession: async () => world.session,
    baseUrl: () => 'https://example.test',
    isPackaged: () => world.packaged,
    isOnline: () => world.online,
    now: () => clock,
    random: () => 0.5,
    onStateChange: (state) => states.push(state),
    onRevoked: () => {
      revocations += 1;
    },
    fetchImpl: async (url, init) => {
      tokenRequests.push({
        url: String(url),
        method: init.method,
        headers: init.headers,
        body: init.body,
        redirect: init.redirect,
      });
      if (world.grantHandler) return world.grantHandler(url, init, tokenRequests.length);
      if (world.grantStatus !== 200) {
        return new Response(JSON.stringify({ error: `HTTP ${world.grantStatus}` }), {
          status: world.grantStatus,
          headers: { 'content-type': 'application/json' },
        });
      }
      world.grantSeq += 1;
      const body = {
        url: 'https://live.example.test',
        projectSlug: 'proj_live',
        token: `jwt_${world.grantSeq}`,
        expiresIn: 300,
        topics: ['user:user_42', 'user:user_42:deploys', 'user:user_42:dispatch', 'user:user_42:bots'],
        ...world.grantOverrides,
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    createWebSocket: (wsUrl, protocols) => {
      const ws = new FakeWebSocket(wsUrl, protocols, { protocol: world.wsProtocol });
      sockets.push(ws);
      queueMicrotask(() => ws._emit("open", {}));
      return {
        socket: ws,
        destroy() {
          ws.destroyed = true;
        },
      };
    },
    log: () => {},
    ...overrides,
  });
  liveClients.add(client);
  return {
    client,
    sockets,
    tokenRequests,
    states,
    world,
    get revocations() {
      return revocations;
    },
    advance(ms) {
      clock += ms;
    },
  };
};

const completeHandshake = async (ws, { project = 'proj_live', userId = 'user_42', connId = 'conn_1', seqByTopic = {} } = {}) => {
  ws.serverSend({ type: 'hello', project, user: { id: userId }, connId });
  await waitFor(() => ws.sent.some((m) => m.type === 'subscribe'), 'subscribe frames');
  const subs = ws.sent.filter((m) => m.type === 'subscribe');
  for (const sub of subs) {
    ws.serverSend({ type: 'subscribed', topic: sub.topic, seq: seqByTopic[sub.topic] ?? 10, peers: [] });
  }
  return subs;
};

await test('relay and Source use exact grants and re-mint on scope changes', async () => {
  const h = makeHarness();
  const wakes = [];
  const relay = 'user:user_42:relay';
  const changes = 'source:repo1:changes';
  h.world.grantOverrides = { topics: [relay, changes, 'source:other:changes'] };
  h.client.registerConsumer('relay', { enabled: true, topics: ['relay'], onWake: ev => wakes.push(ev.topic) });
  const stop = h.client.registerConsumer('changes', {
    enabled: true, topics: [changes, 'source:repo1:deploys'], onWake: ev => wakes.push(ev.topic),
  });
  h.client.accountChanged(true);
  await waitFor(() => h.sockets.length === 1, 'first socket');
  assert.deepEqual(JSON.parse(h.tokenRequests[0].body), { sourceRepoIds: ['repo1'] });
  const subscriptions = await completeHandshake(h.sockets[0]);
  assert.deepEqual(subscriptions.map(s => s.topic).sort(), [changes, relay]);
  assert.equal(h.client.isTopicSubscribed('source:repo1:deploys'), false);
  assert.equal(h.client.isTopicSubscribed(changes), true);
  for (const topic of [changes, relay]) {
    h.sockets[0].serverSend({ type: 'event', topic, seq: 11, kind: 'invalidate', event: 'changed' });
  }
  assert.deepEqual(wakes, [changes, relay]);
  stop();
  await waitFor(() => h.sockets.length === 2, 'reduced scope');
  assert.deepEqual(JSON.parse(h.tokenRequests[1].body), {});
  assert.equal(h.sockets[0].closed, true);
  h.client.stop();
});

// --- Grant validation ---------------------------------------------------------------

await test('validateRealtimeGrant enforces HTTPS in packaged builds, loopback HTTP in dev, and rejects bad fields', () => {
  const valid = {
    url: 'https://realtime.example.test/ignored/path',
    projectSlug: 'my-project_1',
    token: 'tok.abc.def',
    expiresIn: 300,
    topics: ['user:u1:deploys'],
  };
  assert.deepEqual(validateRealtimeGrant(valid, { isPackaged: true }), {
    wsUrl: 'wss://realtime.example.test/v1/projects/my-project_1/ws',
    projectSlug: 'my-project_1',
    token: 'tok.abc.def',
    expiresIn: 300,
    topics: ['user:u1:deploys'],
  });

  // Dev builds allow loopback http -> ws.
  for (const host of ['http://localhost:8787', 'http://127.0.0.1:8787', 'http://[::1]:8787']) {
    const dev = validateRealtimeGrant({ ...valid, url: host }, { isPackaged: false });
    assert.ok(dev.wsUrl.startsWith('ws://'), `expected ws:// for ${host}, got ${dev.wsUrl}`);
    assert.ok(dev.wsUrl.endsWith('/v1/projects/my-project_1/ws'));
    assert.equal(new URL(dev.wsUrl).search, '');
    assert.throws(() => validateRealtimeGrant({ ...valid, url: host }, { isPackaged: true }), /https:/);
  }

  // Non-loopback http is always rejected.
  assert.throws(() => validateRealtimeGrant({ ...valid, url: 'http://realtime.example.test' }, { isPackaged: false }));
  // Rejects credentials, query params, and hash.
  assert.throws(() => validateRealtimeGrant({ ...valid, url: 'https://user:pass@realtime.example.test' }));
  assert.throws(() => validateRealtimeGrant({ ...valid, url: 'https://realtime.example.test?token=1' }));
  assert.throws(() => validateRealtimeGrant({ ...valid, url: 'https://realtime.example.test#frag' }));
  // Rejects bad slug, token, expiresIn, topics.
  assert.throws(() => validateRealtimeGrant({ ...valid, projectSlug: '' }));
  assert.throws(() => validateRealtimeGrant({ ...valid, projectSlug: '../escape' }));
  assert.throws(() => validateRealtimeGrant({ ...valid, projectSlug: 'a'.repeat(129) }));
  assert.throws(() => validateRealtimeGrant({ ...valid, token: '' }));
  assert.throws(() => validateRealtimeGrant({ ...valid, token: 'bad token' }));
  assert.throws(() => validateRealtimeGrant({ ...valid, expiresIn: 0 }));
  assert.throws(() => validateRealtimeGrant({ ...valid, expiresIn: -10 }));
  assert.throws(() => validateRealtimeGrant({ ...valid, expiresIn: Number.NaN }));
  assert.throws(() => validateRealtimeGrant({ ...valid, topics: 'user:u1:deploys' }));
});

// --- Demand-driven idle mode --------------------------------------------------------

await test('zero-consumer idle mode: makes zero token requests and opens zero sockets until a consumer is enabled', async () => {
  const h = makeHarness();
  h.client.registerConsumer('deploys', { enabled: false, topics: ['deploys'] });
  h.client.registerConsumer('dispatch', { enabled: false, topics: ['dispatch'] });
  h.client.accountChanged(true);
  await delay(30);
  assert.equal(h.tokenRequests.length, 0);
  assert.equal(h.sockets.length, 0);
  assert.equal(h.client.isConnected(), false);

  // Enabling one consumer opens the connection; disabling it tears it down cleanly.
  h.client.updateConsumer('deploys', { enabled: true });
  await waitFor(() => h.sockets.length === 1, 'socket opened on demand');
  await completeHandshake(h.sockets[0]);
  assert.equal(h.client.isTopicSubscribed('deploys'), true);
  assert.equal(h.client.isTopicSubscribed('dispatch'), false);

  h.client.updateConsumer('deploys', { enabled: false });
  assert.equal(h.sockets[0].closed, true);
  assert.equal(h.sockets[0].destroyed, true);
  assert.equal(h.client.isConnected(), false);
  assert.equal(h.client.isTopicSubscribed('deploys'), false);
  await delay(30);
  assert.equal(h.sockets.length, 1, 'no reconnect while demand is zero');
});

// --- Handshake, exact grant filtering, event/resync dispatch & since replay ---------

await test('handshake, exact granted-topic filtering, event/resync wake dispatch, and since replay on reconnect', async () => {
  const h = makeHarness({ backoffBaseMs: 15, backoffMaxMs: 30 });
  // Server grants only deploys + bots (omits dispatch).
  h.world.grantOverrides = { topics: ['user:user_42', 'user:user_42:deploys', 'user:user_42:bots'] };

  const wakes = { deploys: [], dispatch: [], bots: [] };
  const connChanges = { deploys: [], dispatch: [], bots: [] };
  h.client.registerConsumer('deploys', {
    enabled: true,
    topics: ['deploys'],
    onWake: (ev) => wakes.deploys.push(ev),
    onConnectedChange: (c) => connChanges.deploys.push(c),
  });
  h.client.registerConsumer('dispatch', {
    enabled: true,
    topics: ['dispatch'],
    onWake: (ev) => wakes.dispatch.push(ev),
    onConnectedChange: (c) => connChanges.dispatch.push(c),
  });
  h.client.registerConsumer('bots', {
    enabled: true,
    topics: ['bots'],
    onWake: (ev) => wakes.bots.push(ev),
    onConnectedChange: (c) => connChanges.bots.push(c),
  });
  h.client.accountChanged(true);

  await waitFor(() => h.sockets.length === 1, 'first socket');
  assert.equal(h.tokenRequests[0].url, 'https://example.test/api/realtime/token');
  assert.equal(h.tokenRequests[0].method, 'POST');
  assert.equal(h.tokenRequests[0].headers.authorization, 'Bearer desktop-sess');
  assert.equal(h.tokenRequests[0].body, '{}');
  assert.equal(h.tokenRequests[0].redirect, 'error');

  const ws1 = h.sockets[0];
  assert.equal(ws1.url, 'wss://live.example.test/v1/projects/proj_live/ws');
  assert.deepEqual(ws1.protocols, [REALTIME_PROTOCOL, 'durango-live.auth.jwt_1']);

  const subs1 = await completeHandshake(ws1, {
    seqByTopic: { 'user:user_42:deploys': 10, 'user:user_42:bots': 20 },
  });
  assert.deepEqual(
    subs1.map((s) => s.topic).sort(),
    ['user:user_42:bots', 'user:user_42:deploys'],
    'only exact granted topics are subscribed'
  );
  assert.equal(h.client.isTopicSubscribed('deploys'), true);
  assert.equal(h.client.isTopicSubscribed('bots'), true);
  assert.equal(h.client.isTopicSubscribed('dispatch'), false, 'ungranted topic stays false');
  assert.deepEqual(connChanges.deploys, [true]);
  assert.deepEqual(connChanges.bots, [true]);
  assert.deepEqual(connChanges.dispatch, []);

  // Event & resync frames wake only the matching consumer.
  ws1.serverSend({ type: 'event', topic: 'user:user_42:deploys', seq: 11, kind: 'invalidate', event: 'deploy.changed' });
  ws1.serverSend({ type: 'resync', topic: 'user:user_42:bots', seq: 25 });
  assert.deepEqual(wakes.deploys, [{ topic: 'user:user_42:deploys', kind: 'event', seq: 11 }]);
  assert.deepEqual(wakes.bots, [{ topic: 'user:user_42:bots', kind: 'resync', seq: 25 }]);
  assert.deepEqual(wakes.dispatch, []);

  // Unexpected drop -> reconnects and passes `since` cursors; accepts replay BEFORE `subscribed` ACK!
  ws1.serverClose(1006, 'network drop');
  assert.equal(h.client.isTopicSubscribed('deploys'), false);
  assert.deepEqual(connChanges.deploys, [true, false]);

  await waitFor(() => h.sockets.length === 2, 'reconnect socket');
  const ws2 = h.sockets[1];
  ws2.serverSend({ type: 'hello', project: 'proj_live', user: { id: 'user_42' }, connId: 'conn_2' });
  await waitFor(() => ws2.sent.filter((m) => m.type === 'subscribe').length === 2, 'reconnect subscribes');
  const subs2 = ws2.sent.filter((m) => m.type === 'subscribe');
  assert.deepEqual(
    subs2.find((s) => s.topic === 'user:user_42:deploys'),
    { type: 'subscribe', topic: 'user:user_42:deploys', since: 11 }
  );
  assert.deepEqual(
    subs2.find((s) => s.topic === 'user:user_42:bots'),
    { type: 'subscribe', topic: 'user:user_42:bots', since: 25 }
  );

  // Server replays seq 12 before sending subscribed ACK (and duplicate seq 11 is ignored).
  ws2.serverSend({ type: 'event', topic: 'user:user_42:deploys', seq: 11, kind: 'invalidate' });
  ws2.serverSend({ type: 'event', topic: 'user:user_42:deploys', seq: 12, kind: 'invalidate' });
  ws2.serverSend({ type: 'subscribed', topic: 'user:user_42:deploys', seq: 12, peers: [] });
  ws2.serverSend({ type: 'subscribed', topic: 'user:user_42:bots', seq: 25, peers: [] });
  assert.equal(h.client.isTopicSubscribed('deploys'), true);
  assert.deepEqual(wakes.deploys, [
    { topic: 'user:user_42:deploys', kind: 'event', seq: 11 },
    { topic: 'user:user_42:deploys', kind: 'event', seq: 12 },
  ]);
});

// --- Reconnect without prior cursor triggers catch-up wake --------------------------

await test('reconnect without prior seq cursor wakes consumers on subscribe catch-up', async () => {
  const h = makeHarness({ backoffBaseMs: 15, backoffMaxMs: 30 });
  const wakes = [];
  h.client.registerConsumer('deploys', {
    enabled: true,
    topics: ['deploys'],
    onWake: (ev) => wakes.push(ev),
  });
  h.client.accountChanged(true);
  await waitFor(() => h.sockets.length === 1, 'socket 1');
  // Subscribed without numeric seq (no cursor stored).
  h.sockets[0].serverSend({ type: 'hello', project: 'proj_live', user: { id: 'user_42' }, connId: 'c1' });
  await waitFor(() => h.sockets[0].sent.length === 1, 'sub 1');
  h.sockets[0].serverSend({ type: 'subscribed', topic: 'user:user_42:deploys', peers: [] });
  assert.equal(wakes.length, 0, 'initial connect does not spuriously wake');

  h.sockets[0].serverClose(1006, 'drop');
  await waitFor(() => h.sockets.length === 2, 'socket 2');
  h.sockets[1].serverSend({ type: 'hello', project: 'proj_live', user: { id: 'user_42' }, connId: 'c2' });
  await waitFor(() => h.sockets[1].sent.length === 1, 'sub 2');
  assert.equal(h.sockets[1].sent[0].since, undefined);
  h.sockets[1].serverSend({ type: 'subscribed', topic: 'user:user_42:deploys', seq: 5, peers: [] });
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].kind, 'reconnect');
});

// --- Invalid hello / handshake timeout ----------------------------------------------

await test('rejects invalid hello frame and reconnects cleanly', async () => {
  const h = makeHarness({ backoffBaseMs: 15, backoffMaxMs: 30 });
  h.client.registerConsumer('deploys', { enabled: true, topics: ['deploys'] });
  h.client.accountChanged(true);
  await waitFor(() => h.sockets.length === 1, 'socket 1');
  // Wrong user id in hello -> rejected and torn down.
  h.sockets[0].serverSend({ type: 'hello', project: 'proj_live', user: { id: 'other_user' }, connId: 'c1' });
  assert.equal(h.sockets[0].closed, true);
  assert.equal(h.sockets[0].destroyed, true);
  assert.equal(h.client.isConnected(), false);

  await waitFor(() => h.sockets.length === 2, 'socket 2 after bad hello');
  await completeHandshake(h.sockets[1]);
  assert.equal(h.client.isConnected(), true);
});

// --- Ping / pong watchdog -----------------------------------------------------------

await test('ping/pong watchdog keeps live sockets open and tears down silent half-open sockets', async () => {
  const h = makeHarness({
    pingIntervalMs: 25,
    idleTimeoutMs: 70,
    backoffBaseMs: 15,
    backoffMaxMs: 30,
  });
  h.client.registerConsumer('bots', { enabled: true, topics: ['bots'] });
  h.client.accountChanged(true);
  await waitFor(() => h.sockets.length === 1, 'socket 1');
  const ws1 = h.sockets[0];
  await completeHandshake(ws1);

  // Wait for first ping and respond with pong -> socket stays healthy beyond idleTimeoutMs.
  await waitFor(() => ws1.sent.some((m) => m.type === 'ping'), 'first ping');
  ws1.serverSend({ type: 'pong', ts: Date.now() });
  await delay(40);
  assert.equal(ws1.closed, false, 'pong reset the idle watchdog');

  // Stop responding -> watchdog tears down ws1 and reconnects ws2.
  await waitFor(() => ws1.closed && ws1.destroyed && h.sockets.length === 2, 'watchdog teardown + reconnect');
  await completeHandshake(h.sockets[1]);
  assert.equal(h.client.isTopicSubscribed('bots'), true);
});

// --- Seamless overlap token rotation ------------------------------------------------

await test('seamless overlap token rotation swaps sockets with zero disconnect gap and preserves cursors', async () => {
  const h = makeHarness({ pingIntervalMs: 60_000, idleTimeoutMs: 60_000 });
  // Very short expiresIn (0.1s -> rotates ~80ms in).
  h.world.grantOverrides = { expiresIn: 0.1 };
  const connChanges = [];
  const wakes = [];
  h.client.registerConsumer('dispatch', {
    enabled: true,
    topics: ['dispatch'],
    onWake: (ev) => wakes.push(ev),
    onConnectedChange: (c) => connChanges.push(c),
  });
  h.client.accountChanged(true);

  await waitFor(() => h.sockets.length === 1, 'socket 1');
  const ws1 = h.sockets[0];
  await completeHandshake(ws1, { seqByTopic: { 'user:user_42:dispatch': 40 } });
  ws1.serverSend({ type: 'event', topic: 'user:user_42:dispatch', seq: 42, kind: 'invalidate' });
  assert.equal(wakes.length, 1);

  // Give rotation plenty of room on the new grant so it doesn't immediately re-rotate.
  h.world.grantOverrides = { expiresIn: 300 };
  await waitFor(() => h.sockets.length === 2, 'pending rotation socket opened');
  const ws2 = h.sockets[1];
  assert.equal(ws1.closed, false, 'old socket stays open while pending socket handshakes');
  assert.equal(h.client.isTopicSubscribed('dispatch'), true);
  assert.deepEqual(ws2.protocols, [REALTIME_PROTOCOL, 'durango-live.auth.jwt_2']);

  // Complete handshake on pending socket -> passes since: 42, swaps atomically, closes ws1.
  const subs2 = await completeHandshake(ws2, { seqByTopic: { 'user:user_42:dispatch': 42 } });
  assert.deepEqual(subs2, [{ type: 'subscribe', topic: 'user:user_42:dispatch', since: 42 }]);
  assert.equal(ws1.closed, true, 'old socket closed after seamless swap');
  assert.equal(ws1.destroyed, true, 'old dispatcher destroyed');
  assert.equal(ws2.closed, false, 'new socket is now active');
  assert.deepEqual(connChanges, [true], 'zero disconnect gap during seamless rotation');
  assert.equal(wakes.length, 1, 'no spurious reconnect wake on seamless rotation');

  // Events on the rotated socket still wake consumers.
  ws2.serverSend({ type: 'event', topic: 'user:user_42:dispatch', seq: 43, kind: 'invalidate' });
  assert.equal(wakes.length, 2);
  assert.equal(wakes[1].seq, 43);
});

// --- Revocation (WS 4001 and grant HTTP 401/409) ------------------------------------

await test('WS close 4001 revokes immediately, clears cursors, stops retrying until accountChanged(true)', async () => {
  const h = makeHarness({ backoffBaseMs: 10, backoffMaxMs: 20 });
  const connChanges = [];
  h.client.registerConsumer('deploys', {
    enabled: true,
    topics: ['deploys'],
    onConnectedChange: (c) => connChanges.push(c),
  });
  h.client.accountChanged(true);
  await waitFor(() => h.sockets.length === 1, 'socket 1');
  await completeHandshake(h.sockets[0], { seqByTopic: { 'user:user_42:deploys': 99 } });

  h.sockets[0].serverClose(4001, 'revoked');
  assert.equal(h.revocations, 1);
  assert.equal(h.client.getState().status, 'revoked');
  assert.equal(h.client.isTopicSubscribed('deploys'), false);
  assert.deepEqual(connChanges, [true, false]);

  await delay(50);
  assert.equal(h.sockets.length, 1, 'does not retry after 4001 revocation');
  assert.equal(h.tokenRequests.length, 1);

  // Fresh accountChanged(true) re-enables and subscribes WITHOUT stale since cursor.
  h.client.accountChanged(true);
  await waitFor(() => h.sockets.length === 2, 'socket 2 after re-auth');
  const subs2 = await completeHandshake(h.sockets[1]);
  assert.equal(subs2[0].since, undefined, 'cursors were cleared on revocation');
  assert.equal(h.client.isTopicSubscribed('deploys'), true);
});

for (const status of [401, 409]) {
  await test(`grant HTTP ${status} triggers revocation and halts retries until accountChanged(true)`, async () => {
    const h = makeHarness({ backoffBaseMs: 10, backoffMaxMs: 20 });
    h.world.grantStatus = status;
    h.client.registerConsumer('bots', { enabled: true, topics: ['bots'] });
    h.client.accountChanged(true);
    await waitFor(() => h.revocations === 1, `revoked on ${status}`);
    assert.equal(h.client.getState().status, 'revoked');
    await delay(40);
    assert.equal(h.tokenRequests.length, 1, 'no retry after grant revocation');
    assert.equal(h.sockets.length, 0);

    h.world.grantStatus = 200;
    h.client.accountChanged(true);
    await waitFor(() => h.sockets.length === 1, 'reconnected after accountChanged(true)');
    await completeHandshake(h.sockets[0]);
    assert.equal(h.client.isTopicSubscribed('bots'), true);
  });
}

// --- Suspend & Resume ---------------------------------------------------------------

await test('suspend closes socket and cancels timers; resume reconnects and wakes consumers once subscribed', async () => {
  const h = makeHarness({ backoffBaseMs: 10, backoffMaxMs: 20 });
  const wakes = [];
  const connChanges = [];
  h.client.registerConsumer('deploys', {
    enabled: true,
    topics: ['deploys'],
    onWake: (ev) => wakes.push(ev),
    onConnectedChange: (c) => connChanges.push(c),
  });
  h.client.accountChanged(true);
  await waitFor(() => h.sockets.length === 1, 'socket 1');
  await completeHandshake(h.sockets[0], { seqByTopic: { 'user:user_42:deploys': 7 } });

  h.client.suspend();
  assert.equal(h.sockets[0].closed, true);
  assert.equal(h.sockets[0].destroyed, true);
  assert.equal(h.client.getState().status, 'paused');
  assert.deepEqual(connChanges, [true, false]);
  await delay(40);
  assert.equal(h.sockets.length, 1, 'no reconnect while suspended');

  h.client.resume();
  await waitFor(() => h.sockets.length === 2, 'socket 2 after resume');
  const subs2 = await completeHandshake(h.sockets[1], { seqByTopic: { 'user:user_42:deploys': 7 } });
  assert.equal(subs2[0].since, 7);
  assert.equal(h.client.isTopicSubscribed('deploys'), true);
  assert.equal(wakes.length, 1, 'resume wakes consumers once subscribed');
  assert.equal(wakes[0].kind, 'resume');
});

// --- Exponential backoff & healthy reset --------------------------------------------

await test('exponential backoff grows up to cap and resets after >= 30s healthy connection', async () => {
  const h = makeHarness({
    backoffBaseMs: 15,
    backoffMaxMs: 45,
    healthyConnectionMs: 30_000,
  });
  let failCount = 0;
  h.world.grantHandler = async () => {
    failCount += 1;
    if (failCount <= 3) {
      return new Response(JSON.stringify({ error: '503' }), { status: 503 });
    }
    h.world.grantSeq += 1;
    return new Response(
      JSON.stringify({
        url: 'https://live.example.test',
        projectSlug: 'proj_live',
        token: `jwt_${h.world.grantSeq}`,
        expiresIn: 300,
        topics: ['user:user_42:deploys'],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };
  h.client.registerConsumer('deploys', { enabled: true, topics: ['deploys'] });
  h.client.accountChanged(true);
  await waitFor(() => h.sockets.length === 1, 'connected after 3 transient 503s');
  assert.equal(h.client.getState().failures, 3);
  await completeHandshake(h.sockets[0]);

  // Advance logical clock past 30s healthy window, then drop socket -> failures resets to 0 before next backoff!
  h.advance(35_000);
  h.sockets[0].serverClose(1006, 'drop after healthy period');
  assert.equal(h.client.getState().failures, 1, 'failures reset to 0 after >=30s healthy before incrementing to 1 for next retry');
  await waitFor(() => h.sockets.length === 2, 'reconnected');
});

// --- Dynamic consumer enable/disable while connected --------------------------------

await test('dynamic consumer enable/disable subscribes and unsubscribes on the open socket', async () => {
  const h = makeHarness();
  const botsChanges = [];
  h.client.registerConsumer('deploys', { enabled: true, topics: ['deploys'] });
  h.client.registerConsumer('bots', {
    enabled: false,
    topics: ['bots'],
    onConnectedChange: (c) => botsChanges.push(c),
  });
  h.client.accountChanged(true);
  await waitFor(() => h.sockets.length === 1, 'socket 1');
  const ws = h.sockets[0];
  await completeHandshake(ws);
  assert.equal(h.client.isTopicSubscribed('deploys'), true);
  assert.equal(h.client.isTopicSubscribed('bots'), false);

  h.client.updateConsumer('bots', { enabled: true });
  await waitFor(() => ws.sent.some((m) => m.type === 'subscribe' && m.topic === 'user:user_42:bots'), 'dynamic subscribe');
  ws.serverSend({ type: 'subscribed', topic: 'user:user_42:bots', seq: 3, peers: [] });
  assert.equal(h.client.isTopicSubscribed('bots'), true);
  assert.deepEqual(botsChanges, [true]);
  assert.equal(h.sockets.length, 1, 'reused open socket');

  h.client.updateConsumer('bots', { enabled: false });
  assert.ok(ws.sent.some((m) => m.type === 'unsubscribe' && m.topic === 'user:user_42:bots'));
  assert.equal(h.client.isTopicSubscribed('bots'), false);
  assert.deepEqual(botsChanges, [true, false]);
  assert.equal(ws.closed, false, 'deploys still active');
});

await test('primary loss during rotation replays once from the last delivered sequence', async () => {
  const h = makeHarness({ backoffBaseMs: 10, backoffMaxMs: 15 });
  const topic = 'user:user_42:bots';
  const wakes = [];
  h.world.grantOverrides = { expiresIn: 0.5 };
  h.client.registerConsumer('bots', { enabled: true, topics: ['bots'], onWake: event => wakes.push(event) });
  h.client.accountChanged(true);
  await waitFor(() => h.sockets.length === 1, 'primary');
  await completeHandshake(h.sockets[0]);
  h.world.grantOverrides = { expiresIn: 300 };
  await waitFor(() => h.sockets.length === 2, 'overlap');
  const pending = h.sockets[1];
  pending.serverSend({ type: 'hello', project: 'proj_live', user: { id: 'user_42' }, connId: 'pending' });
  await waitFor(() => pending.sent.some(frame => frame.type === 'subscribe'), 'pending subscribe');
  h.sockets[0].serverClose();
  const event = { type: 'event', topic, seq: 11, kind: 'invalidate', event: 'bot.changed' };
  pending.serverSend({ type: 'subscribed', topic, seq: 10, peers: [] });
  pending.serverSend(event);
  await waitFor(() => h.sockets.length === 3, 'recovery');
  const [sub] = await completeHandshake(h.sockets[2]);
  assert.equal(sub.since, 10);
  assert.ok(pending.closed && pending.destroyed);
  assert.deepEqual(wakes, []);
  h.sockets[2].serverSend(event);
  assert.deepEqual(wakes, [{ topic, seq: 11, kind: 'event' }]);
  assert.equal(h.sockets.filter(ws => !ws.closed).length, 1);
});

await test('a pending overlap revocation stops both sockets without retrying', async () => {
  const h = makeHarness({ backoffBaseMs: 10, backoffMaxMs: 15 });
  h.world.grantOverrides = { expiresIn: 0.15 };
  h.client.registerConsumer('bots', { enabled: true, topics: ['bots'] });
  h.client.accountChanged(true);
  await waitFor(() => h.sockets.length === 1, 'primary');
  await completeHandshake(h.sockets[0]);
  await waitFor(() => h.sockets.length === 2, 'overlap');
  h.sockets[1].serverClose(4001, 'revoked');
  assert.equal(h.revocations, 1);
  assert.ok(h.sockets.every(ws => ws.closed && ws.destroyed));
  await delay(50);
  assert.equal(h.tokenRequests.length, 2);
});

await test('a changed grant cannot send the new token to the previous endpoint', async () => {
  const h = makeHarness({ backoffBaseMs: 10, backoffMaxMs: 15 });
  h.client.registerConsumer('bots', { enabled: true, topics: ['bots'] });
  h.client.accountChanged(true);
  await waitFor(() => h.sockets.length === 1, 'primary');
  await completeHandshake(h.sockets[0]);
  h.world.grantOverrides = { url: 'https://moved.example.test' };
  h.sockets[0].serverClose();
  await waitFor(() => h.sockets.length === 2, 'new endpoint');
  assert.equal(new URL(h.sockets[1].url).hostname, 'moved.example.test');
  const subs = await completeHandshake(h.sockets[1]);
  assert.equal(subs[0].since, undefined);
});

await test('socket constructor failure retries and demand cancellation stops retries', async () => {
  const h = makeHarness({ backoffBaseMs: 10, backoffMaxMs: 15, createWebSocket() { throw Error('unavailable'); } });
  const unsubscribe = h.client.registerConsumer('bots', { enabled: true, topics: ['bots'] });
  h.client.accountChanged(true);
  await waitFor(() => h.tokenRequests.length >= 2, 'retry');
  unsubscribe();
  const count = h.tokenRequests.length;
  await delay(50);
  assert.equal(h.tokenRequests.length, count);
});

if (failures > 0) {
  console.error(`${failures} test(s) failed`);
  process.exit(1);
}
console.log('durango realtime: all tests passed');
