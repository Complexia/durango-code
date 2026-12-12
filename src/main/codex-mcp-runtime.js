import { externalWebUrl } from './linked-navigation.js';

// The app-server also returns full endpoint URLs, arbitrary tool schemas,
// headers in discovery errors, etc. Only pass this allowlist to the renderer.
const states = new Set(['notStarted', 'starting', 'connected', 'authenticationRequired', 'failed', 'cancelled', 'disabled']);
const authKinds = new Set(['unsupported', 'notLoggedIn', 'bearerToken', 'oAuth']);

const publicServer = (row) => {
  const status = states.has(row.runtimeStatus) ? row.runtimeStatus : null;
  const auth = authKinds.has(row.authStatus) ? row.authStatus : 'unknown';
  const url = externalWebUrl(row.httpOrigin ?? row.httpUrl);
  const origin = url ? new URL(url).origin : null;
  return {
    name: row.name,
    environmentId: row.environmentId ?? null,
    origin,
    status,
    auth,
    toolCount: row.toolsError ? null : Object.keys(row.tools ?? {}).length,
    canSignIn: status !== 'disabled' && auth !== 'unsupported' && auth !== 'bearerToken' &&
      (auth === 'notLoggedIn' || auth === 'oAuth' || status === 'authenticationRequired'),
  };
};

const authorizationUrl = (raw) => {
  const safe = externalWebUrl(raw);
  if (!safe) return null;
  const url = new URL(safe);
  if (url.username || url.password) return null;
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null;
  return url.href;
};

// A dedicated lease isolates RPC IDs from active turns. Never recycle the
// process to refresh MCPs, as other threads can be using it concurrently.
export const withCodexClient = async (lease, { version, requestMs, signal }, run) => {
  const { child } = lease;
  let buffer = '';
  let nextId = 1;
  const loginWait = Symbol('login');
  let pending;
  let closed = false;
  let onLogin;
  const stop = () => {
    closed = true;
    pending?.reject();
  };
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const onData = (chunk) => {
    buffer += chunk.toString();
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg?.method === 'mcpServer/oauthLogin/completed') {
        onLogin?.(msg.params);
      } else if (msg?.method && msg.id != null) {
        // This client cannot service interactive app-server requests.
        try { send({ id: msg.id, error: { code: -32601, message: 'Unsupported request' } }); } catch { stop(); }
      } else if (pending && msg?.id === pending.id && !msg.method) {
        if (msg.error) pending.reject();
        else pending.resolve(msg.result);
      }
    }
  };
  const wait = (id, ms, start) => new Promise((resolve, reject) => {
    if (closed || signal?.aborted) return reject();
    const finish = (done, value) => {
      clearTimeout(timer);
      pending = null;
      done(value);
    };
    const timer = setTimeout(() => finish(reject), ms);
    pending = { id, resolve: (value) => finish(resolve, value), reject: () => finish(reject) };
    try { start(); } catch { finish(reject); }
  });
  const request = (method, params) => {
    const id = nextId++;
    return wait(id, requestMs, () => send({ id, method, params }));
  };

  if (!child || child.closed) throw new Error('unavailable');
  child.stdout.on('data', onData);
  child.once('close', stop);
  signal?.addEventListener('abort', stop);
  try {
    await request('initialize', {
      clientInfo: { name: 'orion', title: 'Durango Code', version },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    send({ method: 'initialized', params: {} });
    return await run({
      request,
      // A dropped transport is not proof that a sample stopped. Send its
      // cancellation on this same connection before releasing the lease.
      sample: async (params) => {
        const id = nextId++;
        try {
          return await wait(id, requestMs, () => send({ id, method: 'thread/sample', params }));
        } catch (error) {
          try { send({ id: nextId++, method: 'thread/sample/cancel', params: { requestId: id } }); } catch {}
          throw error;
        }
      },
      waitForLogin: (ms, start) => wait(loginWait, ms, start),
      listen: (listener) => { onLogin = listener; },
      complete: (ok) => { if (pending?.id === loginWait) pending.resolve(ok); },
      isClosed: () => closed || signal?.aborted,
    });
  } finally {
    signal?.removeEventListener('abort', stop);
    child.off('close', stop);
    child.stdout.off('data', onData);
  }
};

const list = async ({ request }) => {
  const servers = [];
  let cursor;
  const seen = new Set();
  do {
    const page = await request('mcpServerStatus/list', { detail: 'toolsAndAuthOnly', limit: 100, cursor });
    if (!Array.isArray(page?.data)) throw new Error('invalid response');
    for (const row of page.data) {
      if (typeof row?.name === 'string' && row.name &&
          (row.environmentId == null || typeof row.environmentId === 'string')) servers.push(publicServer(row));
    }
    cursor = page.nextCursor;
    if (!cursor) break;
    if (typeof cursor !== 'string' || seen.has(cursor) || seen.size >= 50) throw new Error('invalid cursor');
    seen.add(cursor);
  } while (cursor);
  return servers;
};

const login = async (client, server, openExternal, loginMs) => {
  // Completions are broadcast and may arrive before the browser opener resolves.
  const early = [];
  const isForServer = (event) => event?.name === server.name && event.threadId == null;
  client.listen((event) => {
    if (isForServer(event) && early.length < 16) early.push(event);
  });
  const response = await client.request('mcpServer/oauth/login', {
    name: server.name,
    ...(server.environmentId != null ? { environmentId: server.environmentId } : {}),
    timeoutSecs: Math.ceil(loginMs / 1000),
  });
  const url = authorizationUrl(response?.authorizationUrl);
  if (!url || client.isClosed()) return false;
  const matches = (event) => isForServer(event) && (event.loginId ?? null) === (response.loginId ?? null);
  const completed = early.find(matches);
  if (completed) return completed.success === true;
  return client.waitForLogin(loginMs, () => {
    client.listen((event) => { if (matches(event)) client.complete(event.success === true); });
    Promise.resolve(openExternal(url)).catch(() => client.complete(false));
  });
};

export const createCodexMcpRuntime = ({ manager, openExternal, version = '0.0.0', requestMs = 15000, loginMs = 120000 }) => {
  let busy = false;
  return async (input, signal) => {
    const { action } = input ?? {};
    if (!['list', 'reload', 'login'].includes(action)) return { ok: false, error: 'Unknown Codex MCP action.' };
    if (busy) return { ok: false, error: 'Another Codex MCP connection check or sign-in is in progress.' };
    busy = true;
    let lease;
    let error = 'Could not reach the Codex app server. Check that the Codex CLI is installed and up to date.';
    try {
      lease = await manager.acquire();
      return await withCodexClient(lease, { version, requestMs, signal }, async (client) => {
        if (action === 'login') {
          error = 'Could not verify the server. Check connections again.';
          const matches = (await list(client)).filter((s) =>
            s.name === input.name && s.environmentId === input.environmentId && s.origin === input.origin);
          if (matches.length !== 1) return { ok: false, error };
          if (!matches[0].canSignIn) return { ok: false, error: 'This server does not support OAuth sign-in through Codex.' };
          error = 'Codex sign-in failed or timed out. Check whether the server supports OAuth and try again.';
          if (!await login(client, matches[0], openExternal, loginMs)) return { ok: false, error };
        }
        if (action !== 'list') {
          error = action === 'login' ? 'Signed in, but Codex could not reload its servers.' : 'Codex could not reload its servers.';
          await client.request('config/mcpServer/reload');
        }
        error = 'Could not read Codex MCP status. Check your Codex CLI version and try again.';
        return { ok: true, servers: await list(client) };
      });
    } catch {
      return { ok: false, error };
    } finally {
      lease?.release();
      busy = false;
    }
  };
};
