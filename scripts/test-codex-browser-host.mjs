import assert from 'node:assert/strict';
import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { endianness } from 'node:os';
import { dirname } from 'node:path';
import { startCodexBrowserHost, codexServerEnvironment } from '../src/main/codex-browser-host.js';
import { resolveCodexBrowserRun } from '../src/main/codex-browser-integration.js';

const route = (browserUseMode, extra) => resolveCodexBrowserRun({
  options: { browserUseMode }, appServer: true, builtin: true, accessMode: 'full-access',
  probe: () => assert.fail('No shell diagnostic expected on the ordinary launch path'),
  ...extra,
});
for (const mode of [undefined, 'builtin', 'disabled', 'durango-chrome', 'mcp']) {
  assert.equal((await route(mode, { chromeConnected: true })).host, false);
}
for (const mode of ['auto', 'extension', 'dual']) {
  for (const context of [{ accessMode: 'read-only' }, { review: true }, { appServer: false }, { cuaOverride: { enabled: false } }]) {
    assert.equal((await route(mode, context)).host, false);
  }
}
for (const chromeConnected of [true, false]) {
  const selected = await route('dual', { chromeConnected });
  assert.equal(selected.options.browserUseMode, 'dual');
  assert.equal(selected.host, true, 'explicit dual requests a private host regardless of Durango connection');
}
assert.equal((await route('dual', { accessMode: 'read-only', chromeConnected: true })).options.browserUseMode, 'builtin');
assert.equal((await route('dual', { review: true })).options.browserUseMode, 'builtin');
assert.equal((await route('dual', { builtin: false })).options.browserUseMode, 'disabled');
assert.equal((await route('dual', { cuaOverride: { enabled: false } })).options.browserUseMode, 'durango-chrome');
assert.equal((await route('extension', { chromeConnected: true })).host, true);
assert.equal((await route('auto', { chromeConnected: true })).options.browserUseMode, 'durango-chrome');
for (const ready of [true, false]) {
  const result = await route('auto', { probe: async () => ({ ready }) });
  assert.equal(result.options.browserUseMode, ready ? 'extension' : 'builtin');
  assert.equal(result.host, ready);
  assert.equal(Boolean(result.unavailable), !ready);
}

let active = true;
const host = await startCodexBrowserHost((s, t) => active && s === 'session' && t === 'turn');
const endpoint = host.env.BROWSER_USE_ACCESS_PIPE_PATH;
const key = createPublicKey({ format: 'der', type: 'spki', key: Buffer.from(host.env.BROWSER_USE_ACCESS_VERIFYING_IDENTITY, 'base64') });
const frame = (payload) => {
  const data = Buffer.from(JSON.stringify(payload));
  return Buffer.concat([Buffer.from(new Uint32Array([data.length]).buffer), data]);
};
const exchange = async (data) => {
  const socket = createConnection(endpoint);
  const chunks = [];
  socket.on('data', chunk => chunks.push(chunk));
  await once(socket, 'connect');
  socket.write(data.subarray(0, 2));
  socket.write(data.subarray(2));
  await once(socket, 'close');
  return Buffer.concat(chunks);
};
const params = {
  executorId: host.env.BROWSER_USE_ACCESS_EXECUTOR_ID, sessionId: 'session', turnId: 'turn',
  nonce: randomBytes(32).toString('hex'),
};
const rpc = { id: 1, jsonrpc: '2.0', method: 'browser/access', params };
const check = async (overrides, allowed) => {
  const request = { ...params, ...overrides };
  const reply = await exchange(frame({ ...rpc, params: request }));
  const length = endianness() === 'LE' ? reply.readUInt32LE() : reply.readUInt32BE();
  assert.equal(length, reply.length - 4);
  const { id, result } = JSON.parse(reply.subarray(4));
  assert.equal(id, 1);
  assert.ok(verify(null, Buffer.from(result.payload), key, Buffer.from(result.signature, 'base64')));
  delete request.browserSessionId;
  assert.equal(result.payload, JSON.stringify({ domain: 'codex.browserAccess.v1', request, allowed }));
};
try {
  if (process.platform !== 'win32') {
    assert.equal((await stat(dirname(endpoint))).mode & 0o777, 0o700);
    assert.equal((await stat(endpoint)).mode & 0o777, 0o600);
  }
  assert.equal(codexServerEnvironment(host.env).BROWSER_USE_ACCESS_PIPE_PATH, '');
  assert.equal(codexServerEnvironment({}, host).BROWSER_USE_ACCESS_PIPE_PATH, endpoint);
  await check({}, true);
  await check({ browserSessionId: 'browser' }, true);
  for (const field of ['executorId', 'sessionId', 'turnId']) await check({ [field]: 'foreign' }, false);
  active = false;
  await check({}, false);
  const invalid = [
    Buffer.alloc(4, 255), frame({ ...rpc, method: 'other' }),
    frame({ ...rpc, params: { ...params, nonce: 'bad' } }),
    frame({ ...rpc, params: { ...params, extra: true } }),
  ];
  for (const bytes of invalid) assert.equal((await exchange(bytes)).length, 0);
  const client = createConnection(endpoint);
  await once(client, 'connect');
  const closed = once(client, 'close');
  await host.close();
  await closed;
} finally {
  await host.close();
}
if (process.platform !== 'win32') await assert.rejects(stat(dirname(endpoint)), { code: 'ENOENT' });
console.log('Codex browser routing and signed per-run access tests passed.');
