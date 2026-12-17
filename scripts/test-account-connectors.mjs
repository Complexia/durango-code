// Connectors from the Durango account (src/main/account-connectors.js) and the
// Durango client's listConnectors (src/main/durango-client.js), against a fake
// Durango server on localhost.
//
//   node --no-warnings scripts/test-account-connectors.mjs
import assert from 'node:assert/strict';
import http from 'node:http';

import { threadDurangoMcp, durangoMcpHint } from '../src/main/durango-mcp.js';
import { createDurangoClient } from '../src/main/durango-client.js';
import { createAccountConnectors } from '../src/main/account-connectors.js';

let listResponse = { status: 200, body: { connectors: [] } };
let listDelayMs = 0;
let listCalls = 0;
const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/api/v1/connectors') {
    listCalls += 1;
    assert.equal(req.headers.authorization, 'Bearer dgo_test');
    const timer = setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(listResponse.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(listResponse.body));
    }, listDelayMs);
    timer.unref?.();
    return;
  }
  res.writeHead(404).end();
});
const base = await new Promise((resolve) =>
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))
);

const credentials = {
  async get() {
    return { key: 'dgo_test', keyId: 'key_1', baseUrl: base };
  },
  async refresh() {
    return { key: 'dgo_test', keyId: 'key_1', baseUrl: base };
  },
  async peek() {
    return { key: 'dgo_test', keyId: 'key_1', baseUrl: base };
  },
};
const session = { value: { token: 'desktop-session' } };
const client = createDurangoClient({ credentials, readSession: async () => session.value, webOrigin: () => base });

let clock = 1_000_000;
const connectors = createAccountConnectors({
  getClient: () => client,
  isSignedIn: async () => Boolean(session.value),
  reservedNames: new Set(['orion']),
  now: () => clock,
  runWaitMs: 80,
});

const reset = () => {
  connectors.clear();
  listCalls = 0;
  listDelayMs = 0;
};

// listConnectors keeps only Durango's connector proxy paths, on this device's Durango origin.
listResponse = {
  status: 200,
  body: {
    connectors: [
      { id: 'cn_1', kind: 'notion', name: 'Notion', serverName: 'durango-notion', url: `${base}/api/v1/connectors/cn_1/mcp` },
      { id: 'cn_2', kind: 'custom', name: 'Elsewhere', serverName: 'durango-elsewhere', url: 'https://evil.example/mcp' },
      { id: 'cn_3', kind: 'custom', name: 'Bad name', serverName: 'Bad Name!', url: `${base}/api/v1/connectors/cn_3/mcp` },
      { id: 'cn_4', kind: 'custom', name: 'Linear', serverName: 'durango-linear', url: 'http://localhost:9/api/v1/connectors/cn_4/mcp' },
    ],
  },
};
{
  const listed = await client.listConnectors();
  assert.deepEqual(listed.connectors.map((connector) => connector.serverName), ['durango-notion', 'durango-linear']);
  // A host alias of the same deployment is moved onto this device's origin.
  assert.equal(listed.connectors[1].url, `${base}/api/v1/connectors/cn_4/mcp`);
  assert.equal(listed.authorization, 'Bearer dgo_test');
}

// forRun: HTTP entries with this device's key; local names win.
{
  reset();
  const servers = await connectors.forRun({ taken: ['durango-linear'] });
  assert.deepEqual(servers, [
    {
      name: 'durango-notion',
      transport: 'http',
      url: `${base}/api/v1/connectors/cn_1/mcp`,
      headers: { Authorization: 'Bearer dgo_test' },
    },
  ]);
}

// Cached for a minute, then re-read.
{
  reset();
  await connectors.forRun();
  await connectors.forRun();
  assert.equal(listCalls, 1);
  clock += 61_000;
  listDelayMs = 150;
  const stale = await connectors.forRun();
  assert.equal(stale.length, 2);
  // The turn should resolve before the pending refresh. list() joins it.
  listResponse = { status: 200, body: { connectors: [] } };
  assert.deepEqual((await connectors.list()).connectors, []);
  assert.equal(listCalls, 2);
  assert.deepEqual(await connectors.forRun(), []);
}

// A failing listing never fails the run.
{
  reset();
  listResponse = { status: 500, body: { error: { message: 'down' } } };
  assert.deepEqual(await connectors.forRun(), []);
  const listed = await connectors.list();
  assert.equal(listed.ok, false);
}

// A slow listing doesn't hold up a turn that has nothing cached.
{
  reset();
  listResponse = { status: 200, body: { connectors: [] } };
  listDelayMs = 300;
  const started = Date.now();
  assert.deepEqual(await connectors.forRun(), []);
  assert.ok(Date.now() - started < 260, 'forRun waited for the slow listing');
}

// A listing that was in flight when the account changed is never handed out.
{
  reset();
  listResponse = {
    status: 200,
    body: { connectors: [{ id: 'cn_1', kind: 'notion', name: 'Notion', serverName: 'durango-notion', url: `${base}/api/v1/connectors/cn_1/mcp` }] },
  };
  listDelayMs = 100;
  const before = connectors.forRun();
  await new Promise((resolve) => setTimeout(resolve, 25));
  connectors.clear();
  listResponse = { status: 200, body: { connectors: [] } };
  listDelayMs = 0;
  const after = await connectors.forRun();
  assert.deepEqual(await before, []);
  assert.deepEqual(after, []);
  assert.deepEqual(await connectors.forRun(), []);
}

// A slow refresh may not hold a turn with a cached listing up to the timeout.
{
  let calls = 0;
  let now = 0;
  const instance = createAccountConnectors({
    isSignedIn: async () => true, now: () => now,
    getClient: () => ({ listConnectors: async () => ++calls === 1 ? { connectors: [] } : new Promise(() => {}) }),
  });
  await instance.forRun();
  now += 61_000;
  assert.deepEqual(await Promise.race([instance.forRun(), new Promise(resolve => setTimeout(resolve, 80, 'blocked'))]), []);
  assert.equal(calls, 2);
  instance.clear();
}

// Signed out: nothing, and Settings says so.
{
  reset();
  session.value = null;
  assert.deepEqual(await connectors.forRun(), []);
  assert.deepEqual(await connectors.list(), { ok: true, signedIn: false, connectors: [] });
  assert.equal(listCalls, 0);
}

// The hosted MCP uses the signed-in device even with no connected apps.
// Use only fixtures here: listing and resolving servers never contacts MCP.
{
  const origin = 'https://durango.sh';
  const key = { key: 'dgo_device', origin, baseUrl: origin };
  let credential = key;
  let signedIn = true;
  let listingFails = false;
  let peeks = 0;
  const account = createAccountConnectors({
    isSignedIn: async () => signedIn,
    getClient: () => ({
      listConnectors: async () => {
        if (listingFails) throw new Error('offline');
        return { connectors: [], authorization: 'Bearer stale' };
      },
    }),
    getThreadDurangoMcp: (mcps) => threadDurangoMcp({
      peek: async () => { peeks++; return credential; },
    }, mcps),
  });
  const run = (servers = [], needsSignIn = []) => account.forRun({ threadMcps: { servers, needsSignIn } });
  const [builtin] = await run();
  assert.deepEqual(builtin, {
    name: 'durango', transport: 'http', url: 'https://mcp.durango.sh/mcp',
    headers: { Authorization: 'Bearer dgo_device' }, builtinDurango: true,
  });
  assert.match(durangoMcpHint(builtin), /generate_video/);
  assert.match(durangoMcpHint(builtin), /studio_plan.*studio_frame.*studio_produce.*wait_for_campaign/);
  assert.equal(durangoMcpHint({ url: 'https://other.example/mcp' }), '');
  assert.deepEqual(await account.list(), { ok: true, signedIn: true, connectors: [] });
  assert.deepEqual(await account.forRun(), [], 'bot runs do not inherit the built-in');
  assert.deepEqual(await run([{ name: 'durango', url: 'https://other.example/mcp' }]), []);
  assert.deepEqual(await run([{ name: 'studio', url: builtin.url }]), []);
  assert.deepEqual(await run([], ['durango']), [], 'never silently switch an explicit OAuth account');
  signedIn = false;
  assert.deepEqual(await run(), []);
  assert.equal(peeks, 1, 'signed-out and overridden connections never read the device key');
  signedIn = true;
  listingFails = true;
  assert.deepEqual(await run(), [builtin], 'connector outage does not hide Durango');
  for (credential of [null, { ...key, baseUrl: base }, { ...key, origin: base }, { ...key, key: 'session' }]) {
    assert.deepEqual(await run(), []);
  }
  let finish;
  credential = new Promise((resolve) => { finish = resolve; });
  const beforeSwitch = run();
  await new Promise((resolve) => setImmediate(resolve));
  account.clear();
  finish(key);
  assert.deepEqual(await beforeSwitch, [], 'account changed during credential resolution');
  credential = { ...key, key: 'dgo_next' };
  assert.equal((await run())[0].headers.Authorization, 'Bearer dgo_next');
}

server.closeAllConnections?.();
server.close();
console.log('account connectors: ok');
