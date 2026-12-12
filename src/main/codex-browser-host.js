// The OpenAI Chrome plugin requests a decision for the current turn before
// browser discovery. This private endpoint belongs only to the Codex process
// started for a user-selected ChatGPT extension run. Protocol reference:
// https://github.com/pingdotgg/t3code/pull/34704 (experimental, unversioned IPC).
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { endianness, tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

const headerBytes = 4;
const little = endianness() === 'LE';
const exactFields = (value, fields) =>
  value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));

const parse = (bytes) => {
  const request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!exactFields(request, ['jsonrpc', 'method', 'id', 'params']) ||
      request.jsonrpc !== '2.0' || request.method !== 'browser/access' ||
      !Number.isSafeInteger(request.id)) return;
  const { params } = request;
  const fields = ['executorId', 'sessionId', 'turnId', 'nonce'];
  // CUA may also ask for a Desktop session pipe, which Durango does not own.
  if (params && Object.hasOwn(params, 'browserSessionId')) fields.push('browserSessionId');
  if (!exactFields(params, fields)) return;
  for (const value of Object.values(params)) {
    if (typeof value !== 'string' || !value || value.length > 128) return;
  }
  if (!/^[0-9a-f]{64}$/.test(params.nonce)) return;
  return request;
};

// Never pass a parent application's browser connection to a Codex process.
export const codexServerEnvironment = (env, host) => ({
  ...env,
  BROWSER_USE_ACCESS_EXECUTOR_ID: '',
  BROWSER_USE_ACCESS_VERIFYING_IDENTITY: '',
  BROWSER_USE_ACCESS_PIPE_PATH: '',
  ...host?.env,
});

export async function startCodexBrowserHost(authorize) {
  const executorId = randomUUID();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const clients = new Set();
  let closed = false;
  const server = createServer((socket) => {
    if (closed || clients.size >= 32) return socket.destroy();
    clients.add(socket);
    const timer = setTimeout(() => socket.destroy(), 3000);
    socket.once('close', () => {
      clearTimeout(timer);
      clients.delete(socket);
    });
    socket.on('error', () => socket.destroy());
    // Native-endian length followed by one UTF-8 JSON-RPC request.
    const buffer = Buffer.alloc(1024 + headerBytes);
    let received = 0;
    const receive = (chunk) => {
      if (received + chunk.length > buffer.length) return socket.destroy();
      received += chunk.copy(buffer, received);
      if (received < headerBytes) return;
      const size = little ? buffer.readUInt32LE() : buffer.readUInt32BE();
      const end = headerBytes + size;
      if (!size || end > buffer.length || received > end) return socket.destroy();
      if (received < end) return;
      socket.off('data', receive);
      try {
        const message = parse(buffer.subarray(headerBytes, end));
        if (!message || closed) return socket.destroy();
        const { id, params } = message;
        const allowed = params.executorId === executorId && authorize(params.sessionId, params.turnId) === true;
        // v1 signs these four fields in canonical order. A Desktop-only
        // session pipe is optional and never part of our extension grant.
        const request = { executorId: params.executorId, sessionId: params.sessionId, turnId: params.turnId, nonce: params.nonce };
        const payload = JSON.stringify({ domain: 'codex.browserAccess.v1', request, allowed });
        const signature = sign(null, Buffer.from(payload), privateKey).toString('base64');
        const reply = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { payload, signature } }));
        const header = Buffer.alloc(headerBytes);
        if (little) header.writeUInt32LE(reply.length);
        else header.writeUInt32BE(reply.length);
        socket.end(Buffer.concat([header, reply]));
      } catch {
        socket.destroy();
      }
    };
    socket.on('data', receive);
  });
  let directory;
  let closing;
  const close = () => {
    if (closing) return closing;
    closed = true;
    for (const client of clients) client.destroy();
    closing = (async () => {
      if (server.listening) await new Promise((finish) => server.close(finish));
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    })();
    return closing;
  };
  try {
    let endpoint;
    if (process.platform === 'win32') {
      endpoint = '\\\\.\\pipe\\durango-codex-' + randomUUID();
    } else {
      const base = Buffer.byteLength(tmpdir()) < 75 ? tmpdir() : '/tmp';
      directory = await mkdtemp(join(base, 'dcb-'));
      await chmod(directory, 0o700);
      endpoint = join(directory, 'access.sock');
    }
    server.listen(endpoint);
    await once(server, 'listening');
    server.on('error', close);
    server.unref();
    if (directory) await chmod(endpoint, 0o600);
    return {
      close,
      env: {
        BROWSER_USE_ACCESS_EXECUTOR_ID: executorId,
        BROWSER_USE_ACCESS_PIPE_PATH: endpoint,
        BROWSER_USE_ACCESS_VERIFYING_IDENTITY: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
