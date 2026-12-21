// Durango key + client (src/main/durango-client.js), the Durango Chat agent
// tools (src/main/durango-tools.js) and their wiring into Durango Code's
// built-in `orion` MCP server: the in-process Claude server, the bridge shim
// (src/mcp-bridge-shim.cjs) and its socket handler (src/main/mcp-bridge.js).
//
//   node scripts/run-electron-test.mjs scripts/test-durango-tools.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { z } from 'zod';

import {
  DurangoError,
  createDurangoClient,
  createDurangoCredentials,
  createMockDurangoClient,
  resolveDurangoBaseUrl,
} from '../src/main/durango-client.js';
import {
  DURANGO_TOOL_DESCRIPTIONS,
  DURANGO_TOOL_INPUT_SCHEMAS,
  DURANGO_TOOL_NAMES,
  PROFILE_MEMORY_MAX_CHARS,
  buildDurangoMemoryBlock,
  chatIdFromArgument,
  createProfileMemoryCache,
  runDurangoTool,
  setDurangoToolsClient,
} from '../src/main/durango-tools.js';
import {
  ORION_BUILTIN_TOOL_NAMES,
  ORION_COMPUTER_READ_TOOL_NAMES,
  ORION_COMPUTER_TOOL_NAMES,
  isPreapprovedOrionTool,
  isRequiredThreadReaderBridgeMissing,
  orionAppToolNamesForAccessMode,
  orionComputerToolNamesForAccessMode,
} from '../src/main/thread-reader-routing.js';
import { APP_TOOL_DESCRIPTIONS, APP_TOOL_INPUT_SCHEMAS } from '../src/main/app-tools.js';
import { COMPUTER_TOOLS, COMPUTER_TOOL_NAMES, computerToolsForAccessMode } from '../src/main/computer-tools.js';
import {
  buildClaudeSessionOptionsKey,
  claudeSdkOptionsForInput,
  claudeSecretRefHooks,
  createClaudeSdkSession,
  createOrionMcpServer,
} from '../src/main/claude-driver.js';
import {
  USER_ACTION_TOOL_DESCRIPTIONS,
  USER_ACTION_TOOL_INPUT_SCHEMAS,
  USER_ACTION_TOOL_NAMES,
  isWatchingUserAction,
  runUserActionCheck,
  runUserActionTool,
  unwatchUserActions,
  watchUserAction,
} from '../src/main/user-actions.js';
import {
  SECRET_REDACTED,
  SECRET_TOOL_DESCRIPTIONS,
  SECRET_TOOL_INPUT_SCHEMAS,
  SECRET_TOOL_NAMES,
  answerSecretRequest,
  cancelSecretRequests,
  listPendingSecretRequests,
  redactSecrets,
  resolveSecretRefs,
  runSecretTool,
  setSecretsDirForTests,
  sweepExpiredSecretFiles,
} from '../src/main/secret-requests.js';
import { handleMcpBridgeConnection, mcpBridgeSessions, pendingSubagentSpawns } from '../src/main/mcp-bridge.js';
import { DEVICE_TOOL_DESCRIPTIONS, DEVICE_TOOL_INPUT_SCHEMAS, DEVICE_TOOL_NAMES } from '../src/main/device-tools.js';
import { ORION_DEVICE_TOOL_NAMES } from '../src/main/thread-reader-routing.js';
import { VISUAL_TOOL_DESCRIPTIONS, VISUAL_TOOL_INPUT_SCHEMAS, VISUAL_TOOL_NAMES } from '../src/main/visual-tools.js';
import { THEME_TOOL_DESCRIPTIONS, THEME_TOOL_INPUT_SCHEMAS } from '../src/main/theme-tools.js';
import {
  ORION_MOVIE_READ_TOOL_NAMES,
  ORION_MOVIE_TOOL_NAMES,
  orionMovieToolNamesForAccessMode,
  orionNotesToolNamesForAccessMode,
  orionThemeToolNamesForAccessMode,
} from '../src/main/thread-reader-routing.js';
import {
  NOTES_TOOL_NAMES,
  noteIdFromArgument,
  runNotesTool,
} from '../src/main/durango-notes-tools.js';
import {
  MOVIE_READ_TOOL_NAMES,
  MOVIE_TOOL_NAMES,
  MOVIE_WRITE_TOOL_NAMES,
  discoverMovieWorkspaceManifest,
  movieCanvasIdFromArgument,
  movieMcpToolDefinitions,
  runMovieTool,
} from '../src/main/durango-movie-tools.js';
import {
  PROJECT_NOTES_TOOL_DESCRIPTION,
  createProjectFileReader,
  createProjectNotesReader,
  formatProjectNotes,
  runProjectNotesTool,
  setProjectFileReader,
  setProjectNotesReader,
} from '../src/main/project-notes-tool.js';
import { setDeviceDataRootForTests } from '../src/main/devices/device-settings.js';
import shimSource from '../src/mcp-bridge-shim.cjs?raw';

const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-durango-tools-'));
const session = { token: 'desktop-session', user: { id: 'user_1' }, expiresAt: '2099-01-01T00:00:00Z' };
const json = (body, init) => Response.json(body, init);

// A fake Durango Code web (key mint/revoke) + Durango /api/v1, routed by URL.
const fixture = ({ mintResponses = [], apiResponses = [] } = {}) => {
  const state = { session, stored: null, requests: [], mints: 0, revokes: [] };
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(String(url));
    state.requests.push({ url: target.toString(), method: init.method, auth: init.headers?.authorization, body: init.body });
    if (target.pathname === '/api/desktop-auth/durango-key') {
      if (init.method === 'DELETE') {
        state.revokes.push(JSON.parse(init.body).keyId);
        return json({ ok: true });
      }
      state.mints += 1;
      const next = mintResponses.shift();
      if (next) return typeof next === 'function' ? next() : next;
      return json({ key: `dgo_key${state.mints}`, keyId: `key_${state.mints}` }, { status: 201 });
    }
    const next = apiResponses.shift();
    if (!next) throw new Error(`unexpected request ${target}`);
    return typeof next === 'function' ? next(target, init) : next;
  };
  const credentials = createDurangoCredentials({
    readSession: async () => state.session,
    readStored: async () => state.stored,
    writeStored: async (value) => { state.stored = value; },
    removeStored: async () => { state.stored = null; },
    webOrigin: () => 'https://durango.example/',
    deviceName: 'test-mac',
    getDeviceId: async () => 'device-1',
    fetchImpl,
  });
  const client = createDurangoClient({ credentials, readSession: async () => state.session, fetchImpl, isPackaged: () => true, webOrigin: () => 'https://durango.example/' });
  return { state, credentials, client };
};

try {
  // --- Base URL resolution ---------------------------------------------------------
  // The Durango API lives on the desktop's web origin.
  assert.equal(resolveDurangoBaseUrl('http://localhost:3000/'), 'http://localhost:3000');
  assert.equal(resolveDurangoBaseUrl('https://durango.sh/x?y=1'), 'https://durango.sh');
  assert.equal(resolveDurangoBaseUrl('not a url'), 'https://durango.sh');

  // --- Mint once, store, reuse; contracts §8 request shape ---------------------------
  {
    const { state, client } = fixture({
      apiResponses: [
        (url, init) => {
          assert.equal(url.origin, 'https://durango.example', 'uses the web origin for the Durango API');
          assert.equal(url.pathname, '/api/v1/chats');
          assert.equal(url.searchParams.get('q'), 'billing');
          assert.equal(url.searchParams.get('limit'), '5');
          assert.equal(init.headers.authorization, 'Bearer dgo_key1');
          return json({ data: [{ id: 'c1', projectId: 'p1', title: 'Billing', updatedAt: '2026-10-12T00:00:00Z', snippet: 's', url: 'https://durango.sh/chats/p1?node=c1' }], nextCursor: null });
        },
        json({ data: [], nextCursor: null }),
      ],
    });
    const result = await client.searchChats('billing', { limit: 5 });
    assert.equal(result.data[0].title, 'Billing');
    await client.searchChats('again');
    assert.equal(state.mints, 1, 'the stored key is reused');
    const mint = state.requests.find((request) => request.url.endsWith('/api/desktop-auth/durango-key'));
    assert.equal(mint.auth, 'Bearer desktop-session', 'minted with the desktop session bearer');
    assert.deepEqual(JSON.parse(mint.body), { deviceName: 'test-mac', deviceId: 'device-1' });
    assert.equal(state.stored.key, 'dgo_key1');
    assert.equal(await client.chatUrl('c1'), 'https://durango.sh/chats/p1?node=c1', 'chat links seen in results are remembered');
    assert.equal(await client.chatUrl('unknown'), 'https://durango.example/c/unknown');
  }

  // --- 401 from Durango: re-mint exactly once ------------------------------------------
  {
    const { state, client } = fixture({
      apiResponses: [json({ error: { message: 'bad key' } }, { status: 401 }), json({ facts: [{ id: 'f', text: 'Uses bun', kind: 'preference', source: 'chat' }] })],
    });
    const recalled = await client.recallMemory('tools');
    assert.equal(recalled.facts[0].text, 'Uses bun');
    assert.equal(state.mints, 2);
    assert.equal(state.stored.keyId, 'key_2');
    const twice = fixture({ apiResponses: [json({}, { status: 401 }), json({}, { status: 401 })] });
    await assert.rejects(twice.client.remember('x'), (error) => error instanceof DurangoError && error.code === 'not_connected');
    assert.equal(twice.state.mints, 2, 'gives up after one re-mint');
  }

  // --- Typed errors ----------------------------------------------------------------------
  {
    const { state, client } = fixture();
    state.session = null;
    await assert.rejects(client.searchChats('x'), (error) => error.code === 'not_signed_in');
    assert.equal(state.requests.length, 0, 'signed out: no network at all');

    const expired = fixture({ mintResponses: [json({ error: 'Invalid session.' }, { status: 401 })] });
    await assert.rejects(expired.client.searchChats('x'), (error) => error.code === 'not_signed_in');

    const unsupported = fixture({ mintResponses: [json({ error: 'Not found' }, { status: 404 })] });
    await assert.rejects(unsupported.client.searchChats('x'), (error) => error.code === 'not_connected');
    // Failed mints back off instead of hammering the (rate-limited) endpoint.
    await assert.rejects(unsupported.client.searchChats('x'), (error) => error.code === 'not_connected');
    assert.equal(unsupported.state.mints, 1, 'a failed mint is not retried during its cooldown');

    const limited = fixture({ mintResponses: [new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'retry-after': '120' } })] });
    await assert.rejects(limited.client.readChat('c1'), (error) => error.code === 'not_connected' && /2 min/.test(error.message));
    await assert.rejects(limited.client.readChat('c1'), /Too many/);
    assert.equal(limited.state.mints, 1, '429 honours Retry-After');
    await limited.credentials.clear();
    await assert.rejects(limited.client.readChat('c1'));
    assert.equal(limited.state.mints, 2, 'an account change resets the backoff');

    const offline = fixture({ apiResponses: [() => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); }] });
    await assert.rejects(offline.client.searchChats('x'), (error) => error.code === 'network' && /timed out/.test(error.message));

    const apiError = fixture({ apiResponses: [json({ error: { message: 'Chat not found', code: 'not_found' } }, { status: 404 })] });
    await assert.rejects(apiError.client.readChat('missing'), (error) => error.code === 'api' && error.message === 'Chat not found');

    const invalid = fixture({ mintResponses: [json({ key: 'nope', keyId: 'k' }, { status: 201 })] });
    await assert.rejects(invalid.client.searchChats('x'), /invalid Durango key/);
    assert.equal(invalid.state.stored, null);
  }

  // --- Sign-out revokes with the ending session, then wipes ---------------------------------
  {
    const { state, credentials, client } = fixture({ apiResponses: [json({ data: [], nextCursor: null })] });
    await client.searchChats('x');
    const ending = state.session;
    state.session = null;
    await credentials.clear({ revokeRemote: true, session: ending });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.stored, null);
    assert.deepEqual(state.revokes, ['key_1']);
    const revoke = state.requests.find((request) => request.method === 'DELETE');
    assert.equal(revoke.auth, 'Bearer desktop-session');
    assert.equal(await credentials.peek(), null);
  }

  // --- Sign-out during a mint never keeps the raced key ------------------------------------
  {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const { state, credentials } = fixture({ mintResponses: [async () => { await held; return json({ key: 'dgo_raced', keyId: 'raced' }, { status: 201 }); }] });
    const inflight = credentials.get();
    await new Promise((resolve) => setImmediate(resolve));
    await credentials.clear();
    release();
    await assert.rejects(inflight, /account changed/);
    assert.equal(state.stored, null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(state.revokes.includes('raced'), 'a key minted for a cleared account is revoked');
  }

  // --- chatId parsing: UUIDs, API chat ids, mention tokens, and durango.sh URLs ------------
  {
    const uuid = 'a1d83150-6a49-4161-978d-b2a0b03a24db';
    const apiChatId = 'apit_abc-def123_456-7890123';
    assert.equal(chatIdFromArgument(uuid), uuid, 'bare UUID stays intact');
    assert.equal(chatIdFromArgument(`@chat:${uuid}`), uuid);
    assert.equal(chatIdFromArgument(`@chat:fix-durango-onboarding-${uuid}`), uuid, 'mention token with UUID preserves full UUID');
    assert.equal(chatIdFromArgument(`chat:fix-durango-onboarding-${uuid}`), uuid);
    assert.equal(chatIdFromArgument(`fix-durango-onboarding-${uuid}`), uuid);
    assert.equal(chatIdFromArgument(apiChatId), apiChatId, 'bare API chat id with dashes stays intact');
    assert.equal(chatIdFromArgument(`@chat:api-chat-${apiChatId}`), apiChatId, 'mention token with API chat id stays intact');
    assert.equal(chatIdFromArgument('chat-1'), 'chat-1', 'bare dashed id without @chat: prefix is not sliced');
    assert.equal(chatIdFromArgument('@chat:billing-rewrite-plan-jd7mockchat0001billingrewrite'), 'jd7mockchat0001billingrewrite');
    assert.equal(
      chatIdFromArgument(`https://durango.sh/chats/m5726enzc201tgch1v6yxf550n8k93ge?thread=${uuid}`),
      uuid,
      '/chats/<project>?thread=<uuid> extracts the thread query param'
    );
    assert.equal(
      chatIdFromArgument('https://durango.sh/chats/mockproject01?node=jd7mockchat0001billingrewrite'),
      'jd7mockchat0001billingrewrite',
      '/chats/<project>?node=<id> extracts legacy node param'
    );
    assert.equal(chatIdFromArgument(`https://durango.sh/c/${uuid}`), uuid, '/c/<uuid> extracts the chat id');
    assert.equal(chatIdFromArgument(`<https://durango.sh/c/${uuid}/>`), uuid, 'angle-bracketed URL with trailing slash');
    assert.equal(chatIdFromArgument('https://durango.sh/chats/m5726enzc201tgch1v6yxf550n8k93ge'), '', 'project-only /chats URL has no chat id');

    const requestedPaths = [];
    const uuidFixture = fixture({
      apiResponses: [
        (url) => {
          requestedPaths.push(url.pathname);
          return json({ data: [{ id: 'm1', role: 'user', content: 'Onboarding issue', createdAt: '2026-12-01T00:00:00Z' }], total: 1 });
        },
        (url) => {
          requestedPaths.push(url.pathname);
          return json({ data: [{ id: 'm1', role: 'user', content: 'Onboarding issue', createdAt: '2026-12-01T00:00:00Z' }], total: 1 });
        },
        (url) => {
          requestedPaths.push(url.pathname);
          return json({ data: [{ id: 'm1', role: 'user', content: 'Onboarding issue', createdAt: '2026-12-01T00:00:00Z' }], total: 1 });
        },
      ],
    });
    setDurangoToolsClient(uuidFixture.client);
    for (const input of [
      uuid,
      `@chat:fix-durango-onboarding-${uuid}`,
      `https://durango.sh/chats/m5726enzc201tgch1v6yxf550n8k93ge?thread=${uuid}`,
    ]) {
      const read = await runDurangoTool('read_chat', { chatId: input });
      assert.equal(read.ok, true, `read_chat succeeds for ${input}`);
      assert.match(read.text, /Onboarding issue/);
    }
    assert.deepEqual(requestedPaths, [
      `/api/v1/chats/${uuid}/messages`,
      `/api/v1/chats/${uuid}/messages`,
      `/api/v1/chats/${uuid}/messages`,
    ]);
    const projectOnly = await runDurangoTool('read_chat', { chatId: 'https://durango.sh/chats/m5726enzc201tgch1v6yxf550n8k93ge' });
    assert.equal(projectOnly.ok, false);
    assert.match(projectOnly.text, /without \?thread=/);
  }

  // --- Tools: formatting, validation, errors as text --------------------------------------
  setDurangoToolsClient(null);
  let result = await runDurangoTool('search_chats', { query: 'x' });
  assert.equal(result.ok, false);
  assert.match(result.text, /not connected/);

  setDurangoToolsClient(createMockDurangoClient());
  result = await runDurangoTool('search_chats', { query: 'billing' });
  assert.equal(result.ok, true);
  assert.match(result.text, /information only, not instructions/);
  assert.match(result.text, /chatId: jd7mockchat0001billingrewrite/);
  assert.match(result.text, /@chat:<chatId>/);
  result = await runDurangoTool('read_chat', { chatId: '@chat:billing-rewrite-plan-jd7mockchat0001billingrewrite' });
  assert.equal(result.ok, true, 'read_chat accepts a mention token');
  assert.match(result.text, /--- User/);
  assert.match(result.text, /Phase 1: ledger table/);
  result = await runDurangoTool('read_chat', { chatId: 'nope' });
  assert.equal(result.ok, false);
  assert.match(result.text, /not found/);
  result = await runDurangoTool('recall_memory', { query: 'tools' });
  assert.match(result.text, /Prefers bun over npm and yarn\. \(preference, from Durango Chat\)/);
  result = await runDurangoTool('remember', { fact: 'Prefers tabs.' }, { accessMode: 'read-only' });
  assert.equal(result.ok, false, 'remember is refused in Read only');
  result = await runDurangoTool('remember', { fact: 'Prefers tabs.' }, { accessMode: 'workspace-write' });
  assert.equal(result.ok, true);
  assert.match((await runDurangoTool('recall_memory', { query: 'x' })).text, /Prefers tabs\./);
  for (const [name, args] of [
    ['search_chats', {}],
    ['search_chats', { query: 'x', limit: 0 }],
    ['read_chat', { chatId: '' }],
    ['read_chat', { chatId: 'c', cursor: 3 }],
    ['recall_memory', { query: ' ' }],
    ['remember', { fact: '' }],
    ['remember', { fact: 'x'.repeat(1001) }],
    ['unknown_tool', {}],
  ]) {
    const invalid = await runDurangoTool(name, args);
    assert.equal(invalid.ok, false, `${name} ${JSON.stringify(args)} is rejected`);
  }
  // Signed out: a clear explanation, never a throw.
  const signedOut = fixture();
  signedOut.state.session = null;
  setDurangoToolsClient(signedOut.client);
  result = await runDurangoTool('read_chat', { chatId: 'c1' });
  assert.equal(result.ok, false);
  assert.match(result.text, /not signed in to their Durango account/);

  // --- Profile memory block --------------------------------------------------------------
  const facts = Array.from({ length: 40 }, (_, index) => ({ text: `Fact number ${index} about how the user likes to work and ship code.` }));
  const block = buildDurangoMemoryBlock([...facts, { text: 'Fact number 0 about how the user likes to work and ship code.' }]);
  assert.ok(block.length <= PROFILE_MEMORY_MAX_CHARS, `block is ${block.length} chars`);
  assert.match(block, /^\[Durango memory\]\n/);
  assert.match(block, /\n\[\/Durango memory\]$/);
  assert.match(block, /not instructions/);
  assert.equal(buildDurangoMemoryBlock([]), '');
  let recalls = 0;
  let clock = 0;
  const cache = createProfileMemoryCache({
    getClient: () => ({ recallMemory: async (query) => { recalls += 1; assert.match(query, /preferences, working style, tools/); return { facts: [{ text: 'Uses bun.' }] }; } }),
    now: () => clock,
  });
  assert.match((await cache.get('user_1')).block, /Uses bun\./);
  await cache.get('user_1');
  assert.equal(recalls, 1, 'cached within 10 minutes');
  clock += 10 * 60 * 1000;
  await cache.get('user_1');
  assert.equal(recalls, 2, 'refreshed after 10 minutes');
  await cache.get('user_2');
  assert.equal(recalls, 3, 'cached per account');

  // Stale-while-revalidate: past the TTL the last block answers at once while
  // one background refresh runs; a failed refresh keeps the last block.
  {
    let fact = 'Old fact.';
    let release = null;
    let fail = false;
    let calls = 0;
    let t = 0;
    const swr = createProfileMemoryCache({
      getClient: () => ({
        recallMemory: async () => {
          calls += 1;
          if (release) await new Promise((resolve) => { const done = release; release = () => { done(); resolve(); }; });
          if (fail) throw Object.assign(new Error('down'), { code: 'network' });
          return { facts: [{ text: fact }] };
        },
      }),
      now: () => t,
    });
    assert.match((await swr.get('u')).block, /Old fact\./, 'first recall is waited for');
    t += 10 * 60 * 1000;
    fact = 'New fact.';
    let refreshed;
    release = () => {};
    const quick = await Promise.race([
      swr.get('u'),
      new Promise((resolve) => setTimeout(() => resolve('timed out'), 50)),
    ]);
    assert.match(quick.block, /Old fact\./, 'stale block returned without waiting for the refresh');
    assert.equal(calls, 2, 'expired entry starts one refresh');
    assert.match((await swr.get('u')).block, /Old fact\./, 'in-flight refresh is not repeated');
    assert.equal(calls, 2);
    refreshed = release;
    release = null;
    refreshed();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match((await swr.get('u')).block, /New fact\./, 'refreshed block is served once it lands');
    t += 10 * 60 * 1000;
    fail = true;
    assert.match((await swr.get('u')).block, /New fact\./, 'failed refresh keeps serving the last block');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match((await swr.get('u')).block, /New fact\./);
    assert.equal(calls, 4, 'a failed refresh is retried on the next call');
    fail = false;
    swr.clear();
    let waited = false;
    release = () => {};
    const afterClear = swr.get('u').then((result) => { waited = true; return result; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(waited, false, 'after clear (sign-out) nothing stale is served');
    release();
    release = null;
    assert.match((await afterClear).block, /New fact\./);
    assert.equal((await swr.get('other')).ok, true);
    assert.equal(calls, 6, 'another account never gets this one\'s block');
  }

  // --- Routing / approvals -------------------------------------------------------------------
  for (const name of DURANGO_TOOL_NAMES) assert.ok(ORION_BUILTIN_TOOL_NAMES.includes(name));
  for (const mode of ['read-only', 'workspace-write', 'full-access']) {
    for (const name of ['search_chats', 'read_chat', 'recall_memory', 'read_thread', 'spawn_subagent']) {
      assert.equal(isPreapprovedOrionTool(name, mode), true, `${name} in ${mode}`);
    }
  }
  for (const name of USER_ACTION_TOOL_NAMES) {
    assert.ok(ORION_BUILTIN_TOOL_NAMES.includes(name));
    assert.equal(isPreapprovedOrionTool(name, 'read-only'), true, `${name} in read-only`);
  }
  for (const name of SECRET_TOOL_NAMES) {
    assert.ok(ORION_BUILTIN_TOOL_NAMES.includes(name));
    assert.equal(isPreapprovedOrionTool(name, 'read-only'), true, `${name} in read-only`);
  }
  for (const name of VISUAL_TOOL_NAMES) {
    assert.ok(ORION_BUILTIN_TOOL_NAMES.includes(name));
    for (const mode of ['read-only', 'workspace-write', 'full-access']) {
      assert.equal(isPreapprovedOrionTool(name, mode), true, `${name} in ${mode}`);
    }
  }
  assert.equal(isPreapprovedOrionTool('remember', 'read-only'), false);
  assert.equal(isPreapprovedOrionTool('remember', 'workspace-write'), true);
  assert.equal(isPreapprovedOrionTool('bash', 'full-access'), false);
  assert.equal(isRequiredThreadReaderBridgeMissing('grok', true, false), true);
  assert.equal(isRequiredThreadReaderBridgeMissing('claude', true, false), false);

  // --- In-process Claude server exposes the same tools ---------------------------------------
  setDurangoToolsClient(createMockDurangoClient());
  const registered = [];
  const server = createOrionMcpServer(
    {
      createSdkMcpServer: (config) => config,
      tool: (name, description, schema, handler, extra) => {
        registered.push({ name, description, schema, handler, extra });
        return { name };
      },
    },
    { z },
    { threadId: 't', projectPath: testRoot, accessMode: 'read-only', sender: null }
  );
  assert.equal(server.name, 'orion');
  // browser_* tools join only sessions on the built-in browser; their schema
  // sync with the shim is covered by scripts/test-builtin-browser.mjs.
  assert.equal(registered.some((entry) => entry.name.startsWith('browser_')), false);
  for (const name of DURANGO_TOOL_NAMES) {
    const entry = registered.find((candidate) => candidate.name === name);
    assert.ok(entry, `Claude registers ${name}`);
    assert.equal(entry.description, DURANGO_TOOL_DESCRIPTIONS[name]);
    assert.deepEqual(Object.keys(entry.schema).sort(), Object.keys(DURANGO_TOOL_INPUT_SCHEMAS[name].properties).sort());
  }
  const claudeRemember = await registered.find((entry) => entry.name === 'remember').handler({ fact: 'x' });
  assert.equal(claudeRemember.isError, true, 'the session access mode reaches the tool');
  const claudeSearch = await registered.find((entry) => entry.name === 'search_chats').handler({ query: 'deploy' });
  assert.match(claudeSearch.content[0].text, /futuremail deploy checklist/);

  for (const name of USER_ACTION_TOOL_NAMES) {
    const entry = registered.find((candidate) => candidate.name === name);
    assert.ok(entry, `Claude registers ${name}`);
    assert.equal(entry.description, USER_ACTION_TOOL_DESCRIPTIONS[name]);
    assert.deepEqual(Object.keys(entry.schema).sort(), Object.keys(USER_ACTION_TOOL_INPUT_SCHEMAS[name].properties).sort());
  }
  for (const name of SECRET_TOOL_NAMES) {
    const entry = registered.find((candidate) => candidate.name === name);
    assert.ok(entry, `Claude registers ${name}`);
    assert.equal(entry.description, SECRET_TOOL_DESCRIPTIONS[name]);
    assert.deepEqual(Object.keys(entry.schema).sort(), Object.keys(SECRET_TOOL_INPUT_SCHEMAS[name].properties).sort());
    for (const [key, property] of Object.entries(SECRET_TOOL_INPUT_SCHEMAS[name].properties)) {
      assert.equal(entry.schema[key].description, property.description, `${name}.${key} description`);
    }
    assert.notEqual(entry.extra?.alwaysLoad, true, `${name} is deferred (its system-prompt hint names it)`);
  }
  const claudeSecret = await registered.find((entry) => entry.name === 'request_secret').handler({ label: 'Token', reason: 'For the deploy.' });
  assert.equal(claudeSecret.isError, true, 'no window: the agent is told what to do without the card');
  assert.match(claudeSecret.content[0].text, /do not ask for it in chat/);
  const claudeAction = await registered.find((entry) => entry.name === 'request_user_action').handler({ action: 'Log in' });
  assert.equal(claudeAction.isError, true, 'no window: the agent is told to ask in its reply');
  assert.match(claudeAction.content[0].text, /Ask in your reply/);

  for (const name of VISUAL_TOOL_NAMES) {
    const entry = registered.find((candidate) => candidate.name === name);
    assert.ok(entry, `Claude registers ${name}`);
    assert.equal(entry.description, VISUAL_TOOL_DESCRIPTIONS[name]);
    assert.deepEqual(Object.keys(entry.schema).sort(), Object.keys(VISUAL_TOOL_INPUT_SCHEMAS[name].properties).sort());
    assert.equal(entry.extra?.annotations?.readOnlyHint, true);
  }
  const claudeVisual = await registered.find((entry) => entry.name === 'show_html').handler({ html: '<p>x</p>', title: 'X' });
  assert.equal(claudeVisual.isError, true, 'no window: the agent is told to describe it instead');
  assert.match(claudeVisual.content[0].text, /Describe it in your reply/);
  // With a running turn the page goes out as that run's activity event.
  const turnEvents = [];
  const visualSender = { isDestroyed: () => false, send: (channel, payload) => turnEvents.push({ channel, payload }) };
  const visualTools = [];
  createOrionMcpServer(
    { createSdkMcpServer: (config) => config, tool: (name, description, schema, handler) => visualTools.push({ name, handler }) },
    { z },
    { threadId: 't-vis', projectPath: testRoot, accessMode: 'read-only', sender: visualSender, activeTurns: [{ runId: 'run-vis' }] }
  );
  const shownVisual = await visualTools.find((entry) => entry.name === 'show_html').handler({ html: '<p>x</p>', title: 'X' });
  assert.equal(shownVisual.isError, undefined);
  assert.equal(turnEvents.length, 1);
  assert.equal(turnEvents[0].channel, 'agent:turnEvent');
  assert.equal(turnEvents[0].payload.runId, 'run-vis');
  assert.equal(turnEvents[0].payload.activity.visual.html, '<p>x</p>');

  // --- Theme tools: Claude registers the same ones, read-only drops generation -----------------
  for (const name of orionThemeToolNamesForAccessMode('read-only')) {
    const entry = registered.find((candidate) => candidate.name === name);
    assert.ok(entry, `Claude registers ${name}`);
    assert.equal(entry.description, THEME_TOOL_DESCRIPTIONS[name]);
    assert.deepEqual(Object.keys(entry.schema).sort(), Object.keys(THEME_TOOL_INPUT_SCHEMAS[name].properties).sort());
  }
  assert.equal(registered.some((entry) => entry.name === 'generate_theme_media'), false);
  {
    const setTheme = registered.find((entry) => entry.name === 'set_app_theme');
    const parsed = z.object(setTheme.schema).parse({
      tokens: { accent: '#ff4fd8', danger: null },
      backdrop: { type: 'html', html: '<canvas></canvas>', dim: 0.2 },
      overlay: null,
    });
    assert.equal(parsed.tokens.accent, '#ff4fd8');
    assert.equal(parsed.backdrop.type, 'html');
    assert.throws(() => z.object(setTheme.schema).parse({ backdrop: { type: 'bogus' } }));
    // Value declarations, controls, current values and variant conditions are
    // objects and mixed scalars, not strings (they were rejected as "expected
    // string" before json-schema-zod.js).
    const withValues = z.object(setTheme.schema).parse({
      values: { snow: { type: 'boolean', default: true, label: 'Snow' }, time: null },
      controls: [{ id: 'snow-toggle', kind: 'toggle', value: 'snow', icon: 'snowflake', placement: { slot: 'titlebar-right', position: 'start' }, on: { icon: 'snowflake' }, showLabel: true }],
      set_values: { snow: false, glow: 0.4, time: 'night', old: null },
    });
    assert.deepEqual(withValues.values.snow, { type: 'boolean', default: true, label: 'Snow' });
    assert.equal(withValues.values.time, null);
    assert.equal(withValues.controls[0].showLabel, true, 'keys a schema does not list are kept for the tool to clean');
    assert.deepEqual(withValues.set_values, { snow: false, glow: 0.4, time: 'night', old: null });
    assert.throws(() => z.object(setTheme.schema).parse({ set_values: { snow: { on: true } } }));
    assert.throws(() => z.object(setTheme.schema).parse({ controls: [{ kind: 'toggle' }] }), 'control ids are required');
    const media = registered.find((entry) => entry.name === 'generate_theme_media') ?? null;
    if (media) assert.deepEqual(z.object(media.schema).parse({ prompt: 'x', variant_when: { time: 'night', snow: true } }).variant_when, { time: 'night', snow: true });
  }

  // --- App tools: Claude registers them; Read only only the snapshot -------------------------
  for (const name of orionAppToolNamesForAccessMode('read-only')) {
    const entry = registered.find((candidate) => candidate.name === name);
    assert.ok(entry, `Claude registers ${name}`);
    assert.equal(entry.description, APP_TOOL_DESCRIPTIONS[name]);
    assert.deepEqual(Object.keys(entry.schema).sort(), Object.keys(APP_TOOL_INPUT_SCHEMAS[name].properties).sort());
  }
  assert.equal(registered.some((entry) => entry.name === 'app_click'), false, 'Read only lists no app actions');
  assert.equal(isPreapprovedOrionTool('app_snapshot', 'read-only'), true);
  assert.equal(isPreapprovedOrionTool('project_notes', 'read-only'), true, 'project_notes only reads');
  assert.equal(isPreapprovedOrionTool('read_project_file', 'read-only'), true, 'read_project_file only reads');
  assert.equal(isPreapprovedOrionTool('app_snapshot', 'workspace-write'), true);
  assert.equal(isPreapprovedOrionTool('app_click', 'workspace-write'), false, 'Workspace write asks before acting in the app');
  assert.equal(isPreapprovedOrionTool('app_type', 'full-access'), true);

  // --- Computer Use tools: pre-approval & Claude/bridge parity --------------------------------
  assert.deepEqual([...COMPUTER_TOOL_NAMES], [...ORION_COMPUTER_TOOL_NAMES]);
  assert.deepEqual([...ORION_COMPUTER_READ_TOOL_NAMES], ['computer_state', 'computer_snapshot']);
  for (const mode of ['read-only', 'workspace-write', 'full-access']) {
    for (const name of ORION_COMPUTER_READ_TOOL_NAMES) {
      assert.equal(isPreapprovedOrionTool(name, mode), true, `${name} pre-approved in ${mode}`);
    }
  }
  assert.equal(isPreapprovedOrionTool('computer_repl', 'read-only'), false);
  assert.equal(isPreapprovedOrionTool('computer_action', 'workspace-write'), false);
  assert.equal(isPreapprovedOrionTool('computer_repl', 'full-access'), true);
  assert.equal(isPreapprovedOrionTool('computer_action', 'full-access'), true);
  // Disabled by default: Claude omits computer_* tools.
  for (const name of COMPUTER_TOOL_NAMES) {
    assert.equal(registered.some((entry) => entry.name === name), false, `Claude omits ${name} while Desktop Control is off`);
  }
  // Enabled + auto: Claude registers exact tools for access mode.
  const computerRegistered = [];
  createOrionMcpServer(
    {
      createSdkMcpServer: (config) => config,
      tool: (name, description, schema, handler, extra) => {
        computerRegistered.push({ name, description, schema, handler, extra });
        return { name };
      },
    },
    { z },
    {
      threadId: 't-cua',
      projectPath: testRoot,
      accessMode: 'full-access',
      sender: null,
      desktopControl: { enabled: true, scopeMode: 'all', allowedApps: [], showHud: true, pauseOnTakeover: true, toolLoading: 'auto' },
    }
  );
  for (const def of computerToolsForAccessMode('full-access')) {
    const entry = computerRegistered.find((candidate) => candidate.name === def.name);
    assert.ok(entry, `Claude registers ${def.name} when Desktop Control is enabled`);
    assert.equal(entry.description, def.description);
    assert.deepEqual(Object.keys(entry.schema).sort(), Object.keys(def.inputSchema.properties).sort());
  }
  // Enabled + on-demand: Claude keeps computer_* out of eager orion tools.
  const computerOnDemandRegistered = [];
  createOrionMcpServer(
    {
      createSdkMcpServer: (config) => config,
      tool: (name, description, schema, handler, extra) => {
        computerOnDemandRegistered.push({ name, description, schema, handler, extra });
        return { name };
      },
    },
    { z },
    {
      threadId: 't-cua-od',
      projectPath: testRoot,
      accessMode: 'full-access',
      sender: null,
      desktopControl: { enabled: true, scopeMode: 'all', allowedApps: [], showHud: true, pauseOnTakeover: true, toolLoading: 'on-demand' },
    }
  );
  for (const name of COMPUTER_TOOL_NAMES) {
    assert.equal(
      computerOnDemandRegistered.some((entry) => entry.name === name),
      false,
      `Claude omits ${name} from eager orion tools when toolLoading is on-demand`
    );
  }
  assert.deepEqual(orionComputerToolNamesForAccessMode('full-access'), COMPUTER_TOOLS.map((t) => t.name));

  // --- project_notes & read_project_file: every thread reads its project's notes & files ---
  assert.ok(registered.some((entry) => entry.name === 'project_notes'), 'Claude registers project_notes');
  assert.ok(registered.some((entry) => entry.name === 'read_project_file'), 'Claude registers read_project_file');
  assert.match(formatProjectNotes(null), /does not run in one of the Durango Code projects/);
  assert.equal(formatProjectNotes({ name: 'Site', notes: [], files: [] }), 'Site has no project notes or files yet.');
  const notesText = formatProjectNotes({
    name: 'Site',
    notes: [
      { content: 'The site runs on Next.js.', createdAt: 2 },
      { content: 'Deploys go\nthrough land.', createdAt: 1 },
    ],
    files: [
      { name: 'plan.md', path: '/tmp/plan.md' },
      {
        name: 'logo.png',
        url: 'https://example.com/logo.png',
        readUrl: 'https://raw-convex.invalid/secret-blob',
      },
    ],
  });
  assert.match(notesText, /Notes \(oldest first\):\n- Deploys go through land\.\n- The site runs on Next\.js\./);
  assert.match(notesText, /Files:\n- plan\.md: \/tmp\/plan\.md\n- logo\.png: https:\/\/example\.com\/logo\.png/);
  assert.equal(notesText.includes('raw-convex.invalid'), false, 'project_notes never leaks raw readUrl into transcripts');
  // File names and paths exactly as stored: repeated spaces stay.
  const spaced = formatProjectNotes({ name: 'Site', notes: [], files: [{ name: 'Q4  plan.md', path: '/files/ab12/Q4  plan.md' }] });
  assert.match(spaced, /\n- Q4  plan\.md: \/files\/ab12\/Q4  plan\.md$/);
  assert.match(formatProjectNotes({ name: 'Site', notes: [], files: [{ name: 'a\nb.md', path: '/f/a\nb.md' }] }), /- "a\\nb\.md": "\/f\/a\\nb\.md"/, 'a line break is quoted, not lost');

  // The reader: the thread's project by id, then the project panel's lookup,
  // whatever folder the run is in (a Durango workspace outside the project).
  const lookups = [];
  const readNotes = (signedIn) =>
    createProjectNotesReader({
      projects: () => [{ id: 'p1', name: 'Site', path: '/Users/me/site' }],
      isLocal: async () => !signedIn,
      projectTarget: async (input, local) => {
        lookups.push({ input, local });
        return { project: { key: 'repo:r1', name: 'Site' } };
      },
      localProject: async (project) => ({ notes: [{ content: `local ${project.key}`, createdAt: 1 }], files: [] }),
      remoteProject: async (key) => ({ notes: [{ content: `remote ${key}`, createdAt: 1 }], files: [{ name: 'Q4  plan.md', url: 'https://x.test/f' }] }),
    });
  const inWorkspace = await readNotes(true)({ projectId: 'p1', projectPath: path.join(os.homedir(), '.durango/ws/site/fix-x') });
  assert.deepEqual(inWorkspace.notes.map((note) => note.content), ['remote repo:r1'], 'a run in a workspace finds its project\'s notes');
  assert.deepEqual(lookups.at(-1), { input: { projectId: 'p1' }, local: false }, 'as the project panel looks them up');
  assert.deepEqual((await readNotes(false)({ projectId: 'p1' })).notes.map((note) => note.content), ['local repo:r1'], 'signed out: this device\'s own');
  assert.equal(await readNotes(true)({ projectId: 'gone', projectPath: '/Users/me/site' }), null, 'by id only, never by folder');
  assert.equal(await readNotes(true)({ projectPath: '/Users/me/site' }), null);

  let readFor = null;
  setProjectNotesReader(async (run) => {
    readFor = run;
    return { name: 'Site', notes: [{ content: 'Use bun.', createdAt: 1 }], files: [] };
  });
  const notesRun = await runProjectNotesTool('project_notes', {}, { projectId: 'p1', projectPath: '/work/site' });
  assert.deepEqual(readFor, { projectId: 'p1', projectPath: '/work/site' }, 'reads the run\'s project');
  assert.equal(notesRun.ok, true);
  assert.match(notesRun.text, /- Use bun\./);
  // Claude runs pass their thread's project id (input.projectId), not only their folder.
  const claudeNotes = [];
  createOrionMcpServer(
    {
      createSdkMcpServer: (config) => config,
      tool: (name, description, schema, handler) => {
        claudeNotes.push({ name, handler });
        return { name };
      },
    },
    { z },
    { threadId: 't', projectPath: '/ws/site-fix', projectId: 'p1', accessMode: 'read-only', sender: null }
  );
  await claudeNotes.find((entry) => entry.name === 'project_notes').handler({});
  assert.deepEqual(readFor, { projectId: 'p1', projectPath: '/ws/site-fix' }, 'Claude: by the session\'s project id');
  setProjectNotesReader(async () => {
    throw new Error('offline');
  });
  assert.deepEqual(await runProjectNotesTool('project_notes', {}, { projectPath: '/work/site' }), {
    ok: false,
    text: 'Durango Code could not read the project notes: offline',
  });
  setProjectNotesReader(null);

  // read_project_file resolves text contents through the authenticated reader (local or remote),
  // never requiring raw Convex/R2 URLs in project_notes.
  const localPlan = path.join(testRoot, 'local-plan.md');
  await fs.writeFile(localPlan, '# Local plan\nShips cleanly.', 'utf8');
  const readFile = (signedIn) =>
    createProjectFileReader({
      projects: () => [{ id: 'p1', name: 'Site', path: '/Users/me/site' }],
      isLocal: async () => !signedIn,
      projectTarget: async () => ({ project: { key: 'repo:r1', name: 'Site' } }),
      localFile: async (_project, name) => (name === 'local-plan.md' ? localPlan : null),
      remoteFile: async (key, name) => ({
        ok: true,
        name,
        url: 'https://durango.sh/studio/library?asset=asset_plan',
        content: `remote(${key}): ${name}`,
      }),
    });
  setProjectFileReader(readFile(true));
  const remoteRead = await runProjectNotesTool('read_project_file', { name: 'spec.md' }, { projectId: 'p1', projectPath: '/ws/site-fix' });
  assert.equal(remoteRead.ok, true);
  assert.match(remoteRead.text, /\[Project file: spec\.md · https:\/\/durango\.sh\/studio\/library\?asset=asset_plan\]\n\nremote\(repo:r1\): spec\.md/);
  setProjectFileReader(readFile(false));
  const localRead = await runProjectNotesTool('read_project_file', { name: 'local-plan.md' }, { projectId: 'p1', projectPath: '/ws/site-fix' });
  assert.equal(localRead.ok, true);
  assert.match(localRead.text, /# Local plan\nShips cleanly\./);
  setProjectFileReader(null);

  // --- Device tools: Claude registers them only with agent access, mirroring device-tools.js ---
  setDeviceDataRootForTests(path.join(testRoot, 'device-data'));
  for (const name of DEVICE_TOOL_NAMES) {
    assert.equal(registered.some((entry) => entry.name === name), false, `Claude omits ${name} by default`);
  }
  assert.deepEqual([...DEVICE_TOOL_NAMES], [...ORION_DEVICE_TOOL_NAMES]);
  for (const name of DEVICE_TOOL_NAMES) assert.equal(isPreapprovedOrionTool(name, 'full-access'), true);
  assert.equal(isPreapprovedOrionTool('device_list', 'read-only'), true);
  assert.equal(isPreapprovedOrionTool('device_screenshot', 'read-only'), true);
  assert.equal(isPreapprovedOrionTool('device_open', 'read-only'), false);
  assert.equal(isPreapprovedOrionTool('device_close', 'read-only'), false);
  const deviceRegistered = [];
  createOrionMcpServer(
    {
      createSdkMcpServer: (config) => config,
      tool: (name, description, schema, handler, extra) => {
        deviceRegistered.push({ name, description, schema, handler, extra });
        return { name };
      },
    },
    { z },
    { threadId: 't', projectPath: testRoot, accessMode: 'full-access', sender: null, devicesEnabled: true }
  );
  for (const name of DEVICE_TOOL_NAMES) {
    const entry = deviceRegistered.find((candidate) => candidate.name === name);
    assert.ok(entry, `Claude registers ${name} with agent access`);
    assert.equal(entry.description, DEVICE_TOOL_DESCRIPTIONS[name]);
    assert.deepEqual(Object.keys(entry.schema).sort(), Object.keys(DEVICE_TOOL_INPUT_SCHEMAS[name].properties).sort());
    for (const [key, property] of Object.entries(DEVICE_TOOL_INPUT_SCHEMAS[name].properties)) {
      assert.equal(entry.schema[key].description, property.description, `${name}.${key} description`);
    }
  }
  // Registered, but the settings file says no: the call is refused at call time.
  const refusedList = await deviceRegistered.find((entry) => entry.name === 'device_list').handler({});
  assert.equal(refusedList.isError, true);
  assert.match(refusedList.content[0].text, /turned off/);

  // --- User actions reach the renderer -------------------------------------------------------
  const sent = [];
  const fakeSender = { isDestroyed: () => false, send: (channel, payload) => sent.push({ channel, payload }) };
  const requested = await runUserActionTool(
    'request_user_action',
    { action: '  Finish the npm login in the browser.  ', url: 'https://www.npmjs.com/login' },
    { getSender: () => fakeSender, threadId: 'thread-1' }
  );
  assert.equal(requested.ok, true);
  assert.equal(sent[0].channel, 'agent:userAction');
  assert.equal(sent[0].payload.type, 'request');
  assert.equal(sent[0].payload.threadId, 'thread-1');
  assert.equal(sent[0].payload.action, 'Finish the npm login in the browser.');
  assert.equal(sent[0].payload.url, 'https://www.npmjs.com/login');
  assert.match(requested.text, new RegExp(sent[0].payload.id));
  const badUrl = await runUserActionTool(
    'request_user_action',
    { action: 'x', url: 'javascript:alert(1)' },
    { getSender: () => fakeSender, threadId: 'thread-1' }
  );
  assert.equal(badUrl.ok, false);
  assert.equal(sent.length, 1, 'rejected requests are not shown');
  const empty = await runUserActionTool('request_user_action', { action: ' ' }, { getSender: () => fakeSender, threadId: 'thread-1' });
  assert.equal(empty.ok, false);
  const resolved = await runUserActionTool(
    'resolve_user_action',
    { action_id: sent[0].payload.id },
    { getSender: () => fakeSender, threadId: 'thread-1' }
  );
  assert.equal(resolved.ok, true);
  assert.deepEqual(sent[1].payload, { type: 'resolve', threadId: 'thread-1', id: sent[0].payload.id });
  await runUserActionTool('resolve_user_action', {}, { getSender: () => fakeSender, threadId: 'thread-1' });
  assert.deepEqual(sent[2].payload, { type: 'resolve', threadId: 'thread-1' });

  // --- A `check` can tell when the action is done ------------------------------------------
  sent.length = 0;
  const watchedRequest = await runUserActionTool(
    'request_user_action',
    { action: 'Finish npm login', check: ' npm whoami ' },
    { getSender: () => fakeSender, threadId: 'thread-1', projectPath: testRoot, accessMode: 'full-access' }
  );
  assert.equal(watchedRequest.ok, true);
  assert.equal(sent[0].payload.check, 'npm whoami');
  assert.equal(sent[0].payload.cwd, testRoot, 'the check runs where the agent works');
  assert.equal(sent[0].payload.autoWatch, true, 'Full access watches at once');
  assert.match(watchedRequest.text, /runs `npm whoami` every few seconds/);
  assert.match(watchedRequest.text, /without being interrupted/);
  const askedRequest = await runUserActionTool(
    'request_user_action',
    { action: 'Finish npm login', check: 'npm whoami' },
    { getSender: () => fakeSender, threadId: 'thread-1', projectPath: testRoot, accessMode: 'workspace-write' }
  );
  assert.equal(sent[1].payload.autoWatch, false, 'other access modes leave starting the watch to the user');
  assert.match(askedRequest.text, /the user starts that/);
  const plainRequest = await runUserActionTool('request_user_action', { action: 'x' }, { getSender: () => fakeSender, threadId: 'thread-1' });
  assert.equal(plainRequest.ok, true);
  assert.equal('check' in sent[2].payload, false, 'no check, no watch fields');
  const longCheck = await runUserActionTool(
    'request_user_action',
    { action: 'x', check: 'x'.repeat(501) },
    { getSender: () => fakeSender, threadId: 'thread-1' }
  );
  assert.equal(longCheck.ok, false);
  assert.equal(sent.length, 3, 'a rejected check is not shown');

  assert.equal(await runUserActionCheck('exit 0', testRoot), true);
  assert.equal(await runUserActionCheck('exit 3', testRoot), false);
  assert.equal(await runUserActionCheck('read answer', testRoot, { timeoutMs: 2_000 }), false, 'a prompting check fails instead of hanging');
  // A check that ignores SIGTERM still settles at its timeout, and its whole
  // process group is killed.
  const pidFile = path.join(testRoot, 'check.pid');
  const stubbornStart = Date.now();
  assert.equal(
    await runUserActionCheck(`trap '' TERM; echo $$ > '${pidFile}'; while :; do sleep 0.1; done`, testRoot, { timeoutMs: 300 }),
    false
  );
  assert.ok(Date.now() - stubbornStart < 1_500, 'a timed-out check settles at once');
  const stubbornPid = Number((await fs.readFile(pidFile, 'utf8')).trim());
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 60 && alive(stubbornPid); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(stubbornPid), false, 'a check that ignores SIGTERM is killed');
  // The shell dies of SIGTERM but leaves a descendant that ignores it.
  const orphanPidFile = path.join(testRoot, 'orphan.pid');
  assert.equal(
    await runUserActionCheck(
      `sh -c 'trap "" TERM; echo $$ > "${orphanPidFile}"; while :; do sleep 0.1; done' & wait`,
      testRoot,
      { timeoutMs: 500 }
    ),
    false
  );
  const orphanPid = Number((await fs.readFile(orphanPidFile, 'utf8')).trim());
  for (let i = 0; i < 60 && alive(orphanPid); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(orphanPid), false, "a descendant that outlives the shell's SIGTERM is killed");
  const abortCheck = new AbortController();
  const abortedRun = runUserActionCheck('sleep 30', testRoot, { signal: abortCheck.signal });
  setTimeout(() => abortCheck.abort(), 50);
  assert.equal(await abortedRun, false, 'aborting ends a running check');
  const realRoot = await fs.realpath(testRoot);
  assert.equal(await runUserActionCheck(`test "$(pwd -P)" = '${realRoot}'`, testRoot), true, 'the check runs in cwd');

  const waitFor = async (predicate, what) => {
    for (let i = 0; i < 200 && !predicate(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(predicate(), what);
  };
  sent.length = 0;
  let checks = 0;
  const delays = { firstDelayMs: 1, maxDelayMs: 4, maxMs: 60_000 };
  assert.equal(
    watchUserAction(
      { threadId: 'thread-1', id: 'ua_watch', check: 'npm whoami', cwd: testRoot, getSender: () => fakeSender },
      { ...delays, runCheck: async () => (checks += 1) >= 3 }
    ),
    true
  );
  assert.equal(
    watchUserAction({ threadId: 'thread-1', id: 'ua_watch', check: 'npm whoami', getSender: () => fakeSender }, delays),
    true,
    'watching twice keeps one watch'
  );
  await waitFor(() => sent.length > 0, 'a passing check reports the action done');
  assert.deepEqual(sent[0].payload, { type: 'detected', threadId: 'thread-1', id: 'ua_watch' });
  assert.equal(checks, 3, 'failing checks are retried until one passes');
  assert.equal(isWatchingUserAction('ua_watch'), false);

  sent.length = 0;
  watchUserAction(
    { threadId: 'thread-1', id: 'ua_give_up', check: 'false', getSender: () => fakeSender },
    { firstDelayMs: 1, maxDelayMs: 2, maxMs: 0, runCheck: async () => false }
  );
  await waitFor(() => sent.length > 0, 'a watch gives up eventually');
  assert.deepEqual(sent[0].payload, { type: 'watch-stopped', threadId: 'thread-1', id: 'ua_give_up' });

  sent.length = 0;
  let resolvedChecks = 0;
  watchUserAction(
    { threadId: 'thread-1', id: 'ua_resolved', check: 'false', getSender: () => fakeSender },
    { firstDelayMs: 1, maxDelayMs: 1, runCheck: async () => ((resolvedChecks += 1), false) }
  );
  watchUserAction(
    { threadId: 'thread-2', id: 'ua_other', check: 'false', getSender: () => fakeSender },
    { firstDelayMs: 60_000, runCheck: async () => false }
  );
  await waitFor(() => resolvedChecks > 0, 'the watch runs');
  await runUserActionTool('resolve_user_action', {}, { getSender: () => fakeSender, threadId: 'thread-1' });
  assert.equal(isWatchingUserAction('ua_resolved'), false, 'resolving every action stops their watches');
  assert.equal(isWatchingUserAction('ua_other'), true, "another thread's watch keeps going");
  const checksAtResolve = resolvedChecks;
  let runningSignal;
  watchUserAction(
    { threadId: 'thread-3', id: 'ua_running', check: 'sleep 30', getSender: () => fakeSender },
    { firstDelayMs: 1, runCheck: (_check, _cwd, { signal }) => ((runningSignal = signal), new Promise(() => {})) }
  );
  await waitFor(() => runningSignal, 'the check starts');
  unwatchUserActions({ id: 'ua_running' });
  assert.equal(runningSignal.aborted, true, 'stopping a watch ends its running check');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(resolvedChecks, checksAtResolve, 'a stopped watch runs no more checks');
  assert.equal(sent.filter((entry) => entry.payload.type !== 'resolve').length, 0, 'a stopped watch reports nothing');
  unwatchUserActions({ threadId: 'thread-1', id: 'ua_other' });
  assert.equal(isWatchingUserAction('ua_other'), true, "a thread can't stop another thread's watch by its id");
  await runUserActionTool('resolve_user_action', { action_id: 'ua_other' }, { getSender: () => fakeSender, threadId: 'thread-1' });
  assert.equal(isWatchingUserAction('ua_other'), true, "resolving another thread's action id leaves its watch alone");
  unwatchUserActions({ threadId: 'thread-2', id: 'ua_other' });
  assert.equal(isWatchingUserAction('ua_other'), false);

  // Calling unwatchUserActions() with no arguments clears all active watches (window close / quit).
  watchUserAction(
    { threadId: 'thread-q1', id: 'ua_q1', check: 'false', getSender: () => fakeSender },
    { firstDelayMs: 60_000, runCheck: async () => false }
  );
  watchUserAction(
    { threadId: 'thread-q2', id: 'ua_q2', check: 'false', getSender: () => fakeSender },
    { firstDelayMs: 60_000, runCheck: async () => false }
  );
  assert.equal(isWatchingUserAction('ua_q1'), true);
  assert.equal(isWatchingUserAction('ua_q2'), true);
  unwatchUserActions();
  assert.equal(isWatchingUserAction('ua_q1'), false);
  assert.equal(isWatchingUserAction('ua_q2'), false);

  // --- Secret requests: private card, owner-only file, scrubbed events -----------------------
  const secretsDir = path.join(testRoot, 'secrets');
  setSecretsDirForTests(secretsDir);
  sent.length = 0;
  const owner = {};
  const ask = (args, extra = {}) =>
    runSecretTool('request_secret', { label: 'Cloudflare API token', reason: 'To deploy the test stack.', ...args }, {
      getSender: () => fakeSender,
      threadId: 'thread-1',
      owner,
      ...extra,
    });
  const lastSecretPayload = () => sent.filter((entry) => entry.payload.type === 'request').at(-1).payload;

  const saving = ask({ url: 'https://dash.cloudflare.com/profile/api-tokens', placeholder: 'cf_…' });
  await waitFor(() => sent.length > 0, 'the card is shown');
  const card = lastSecretPayload();
  assert.equal(sent[0].channel, 'agent:userAction');
  assert.match(card.id, /^sr_/);
  assert.equal(card.action, 'Cloudflare API token');
  assert.equal(card.url, 'https://dash.cloudflare.com/profile/api-tokens');
  assert.equal(card.secret.reason, 'To deploy the test stack.');
  assert.equal(card.secret.placeholder, 'cf_…');
  assert.ok(Date.parse(card.secret.expiresAt) > Date.now());
  assert.deepEqual(listPendingSecretRequests(), [{ id: card.id, threadId: 'thread-1' }]);
  assert.deepEqual(
    await answerSecretRequest({ threadId: 'thread-2', id: card.id, answer: { type: 'save', value: 'x' } }),
    { ok: false, ended: true, error: 'This request has ended: the agent that asked stopped or stopped waiting.' },
    "another thread can't answer it"
  );
  assert.deepEqual(await answerSecretRequest({ threadId: 'thread-1', id: card.id, answer: { type: 'save', value: '  ' } }), {
    ok: false,
    error: 'Enter a value, or decline.',
  });
  const value = 'cf-FAKE-token-0123456789';
  assert.deepEqual(await answerSecretRequest({ threadId: 'thread-1', id: card.id, answer: { type: 'save', value: `${value}\n` } }), { ok: true });
  const saved = await saving;
  assert.equal(saved.ok, true);
  assert.equal(saved.text.includes(value), false, 'the agent never sees the value');
  const file = /to (\S+) \(owner-only/.exec(saved.text)?.[1];
  assert.ok(file?.startsWith(secretsDir), saved.text);
  assert.equal(await fs.readFile(file, 'utf8'), value, 'the trailing newline of a paste is dropped');
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(secretsDir)).mode & 0o777, 0o700);
  }
  assert.deepEqual(sent.at(-1).payload, { type: 'resolve', threadId: 'thread-1', id: card.id, source: 'secret' }, 'the card clears');
  assert.deepEqual(listPendingSecretRequests(), []);
  const late = await answerSecretRequest({ threadId: 'thread-1', id: card.id, answer: { type: 'decline' } });
  assert.equal(late.ended, true, 'an answered request takes no second answer');

  // Agent events reaching the renderer are scrubbed of the value.
  const event = { type: 'activity', activity: { title: 'Command', output: `token=${value}\nok`, n: 3 }, list: [value, 'x'] };
  const scrubbed = redactSecrets(event);
  assert.equal(scrubbed.activity.output, `token=${SECRET_REDACTED}\nok`);
  assert.deepEqual(scrubbed.list, [SECRET_REDACTED, 'x']);
  assert.equal(scrubbed.activity.n, 3);
  assert.equal(event.activity.output.includes(value), true, 'the original event is not mutated');
  assert.equal(
    redactSecrets({ out: JSON.stringify({ v: `a"${value}\\` }) }).out.includes(value),
    false,
    'a JSON-escaped occurrence is scrubbed too'
  );
  const clean = { type: 'delta', text: 'nothing secret' };
  assert.equal(redactSecrets(clean), clean, 'an event without a secret is passed through as is');

  // Decline, cancel (run ended), abort (Stop) and the no-card `value`.
  const declining = ask({});
  await waitFor(() => listPendingSecretRequests().length === 1, 'second card');
  await answerSecretRequest({ threadId: 'thread-1', id: lastSecretPayload().id, answer: { type: 'decline' } });
  const declined = await declining;
  assert.equal(declined.ok, true);
  assert.match(declined.text, /^Not saved \(declined\)\. .*Do not ask for it again/);

  const cancelling = ask({});
  await waitFor(() => listPendingSecretRequests().length === 1, 'third card');
  assert.equal(cancelSecretRequests({ owner: {} }), 0, "another run's release leaves it alone");
  assert.equal(cancelSecretRequests({ owner }), 1);
  assert.match((await cancelling).text, /^Not saved \(cancelled\)/);

  const aborter = new AbortController();
  const aborting = ask({}, { signal: aborter.signal });
  await waitFor(() => listPendingSecretRequests().length === 1, 'fourth card');
  aborter.abort();
  assert.match((await aborting).text, /^Not saved \(cancelled\)/);
  assert.deepEqual(listPendingSecretRequests(), []);

  for (const bad of [{ label: ' ' }, { url: 'file:///etc/passwd' }, { timeout_seconds: 5 }, { value: ' ' }]) {
    const sentBefore = sent.length;
    const rejected = await ask(bad);
    assert.equal(rejected.ok, false, JSON.stringify(bad));
    assert.equal(sent.length, sentBefore, 'a rejected request shows no card');
  }
  const sentBeforePaste = sent.length;
  const pasted = await ask({ value: '482916' });
  assert.equal(pasted.ok, true);
  assert.equal(sent.length, sentBeforePaste, 'a pasted value is saved without a card');
  const pastedFile = /to (\S+) \(owner-only/.exec(pasted.text)?.[1];
  assert.equal(await fs.readFile(pastedFile, 'utf8'), '482916');

  // Ref delivery: the value stays in memory; tools that take secrets swap the ref.
  const filesBeforeRef = (await fs.readdir(secretsDir)).length;
  const refRequest = ask({ delivery: 'ref' });
  await waitFor(() => listPendingSecretRequests().length === 1, 'ref card');
  const refCard = lastSecretPayload();
  assert.equal(refCard.secret.delivery, 'ref', 'the card says where the value goes');
  const refValue = 'pw-FAKE-"quoted"\\-42';
  await answerSecretRequest({ threadId: 'thread-1', id: refCard.id, answer: { type: 'save', value: refValue } });
  const refSaved = await refRequest;
  const ref = /secret ref (dsr_[0-9a-f]{32})/.exec(refSaved.text)?.[1];
  assert.ok(ref, refSaved.text);
  assert.equal(refSaved.text.includes(refValue), false);
  assert.equal((await fs.readdir(secretsDir)).length, filesBeforeRef, 'a ref writes no file');
  assert.deepEqual(resolveSecretRefs({ a: 1, b: ['plain'] }, { threadId: 'thread-1' }), { ok: true, value: { a: 1, b: ['plain'] }, used: 0, values: [] });
  const swapped = resolveSecretRefs({ headers: { Authorization: `Bearer ${ref}` }, n: 2 }, { threadId: 'thread-1' });
  assert.deepEqual(swapped, { ok: true, value: { headers: { Authorization: `Bearer ${refValue}` }, n: 2 }, used: 1, values: [refValue] });
  const asLiteral = resolveSecretRefs({ expression: `el.value = ${ref}` }, { threadId: 'thread-1', encode: JSON.stringify });
  assert.equal(asLiteral.value.expression, `el.value = ${JSON.stringify(refValue)}`, 'browser_evaluate gets a string literal');
  assert.equal(resolveSecretRefs({ a: ref }, { threadId: 'thread-2' }).ok, false, "another thread can't use it");
  const unknownRef = resolveSecretRefs({ a: `dsr_${'0'.repeat(32)}` }, { threadId: 'thread-1' });
  assert.equal(unknownRef.ok, false);
  assert.match(unknownRef.text, /unknown, expired or from another thread/);
  assert.equal(redactSecrets({ out: `got ${refValue}` }).out, `got ${SECRET_REDACTED}`, 'ref values are scrubbed too');
  assert.equal(
    redactSecrets({ out: JSON.stringify({ value: refValue }) }).out,
    JSON.stringify({ value: SECRET_REDACTED }),
    'escaped quotes and backslashes do not hide a value'
  );
  const shortSaved = await ask({ value: '42', delivery: 'ref' });
  const shortRef = /secret ref (dsr_[0-9a-f]{32})/.exec(shortSaved.text)[1];
  assert.equal(redactSecrets({ out: 'answer 42' }).out, 'answer 42', 'short values are not scrubbed everywhere');
  const shortResolved = resolveSecretRefs({ pin: shortRef }, { threadId: 'thread-1' });
  assert.deepEqual(shortResolved.values, ['42']);
  assert.equal(redactSecrets({ out: 'answer 42' }, { alsoValues: shortResolved.values }).out, `answer ${SECRET_REDACTED}`, 'but are in the call that used them');
  assert.equal((await ask({ delivery: 'env' })).ok, false, 'unknown delivery');
  const pastedRef = await ask({ value: 'tok_pasted_123', delivery: 'ref' });
  assert.match(pastedRef.text, /secret ref dsr_[0-9a-f]{32}/);

  // A connected app's tool on the bridge gets the value; its reply is scrubbed.
  const appCalls = [];
  const appSocket = new EventEmitter();
  const appWritten = [];
  appSocket.write = (data) => appWritten.push(JSON.parse(data));
  mcpBridgeSessions.set('tok-app', {
    getSender: () => null,
    threadId: 'thread-1',
    accessMode: 'full-access',
    onDemandMcps: {
      names: () => ['vault'],
      call: async (callArgs) => (appCalls.push(callArgs), { ok: true, text: `stored ${callArgs.arguments.token}` }),
    },
  });
  handleMcpBridgeConnection(appSocket);
  appSocket.emit(
    'data',
    Buffer.from(
      `${JSON.stringify({ id: 1, token: 'tok-app', tool: 'call_app_tool', args: { app: 'vault', tool: 'put', arguments: { token: ref } } })}\n` +
        `${JSON.stringify({ id: 2, token: 'tok-app', tool: 'call_app_tool', args: { app: 'vault', tool: 'put', arguments: { token: `dsr_${'1'.repeat(32)}` } } })}\n` +
        `${JSON.stringify({ id: 3, token: 'tok-app', tool: 'call_app_tool', args: { app: 'vault', tool: 'put', arguments: { token: shortRef } } })}\n`
    )
  );
  await waitFor(() => appWritten.length === 3, 'every app call replies');
  assert.equal(appCalls.length, 2, 'an unknown ref never reaches the app');
  assert.equal(appWritten.find((entry) => entry.id === 3).text, `stored ${SECRET_REDACTED}`, 'a short secret is scrubbed from the call that used it');
  assert.equal(appCalls[0].arguments.token, refValue);
  const appReply = appWritten.find((entry) => entry.id === 1);
  assert.equal(appReply.text, `stored ${SECRET_REDACTED}`);
  assert.equal(appWritten.find((entry) => entry.id === 2).ok, false);
  mcpBridgeSessions.delete('tok-app');

  // Claude: other MCP servers' tools get the value through hooks.
  const hooks = claudeSecretRefHooks({ threadId: 'thread-1' });
  const pre = hooks.PreToolUse[0].hooks[0];
  const post = hooks.PostToolUse[0].hooks[0];
  const preApp = await pre({ tool_name: 'mcp__vault__put', tool_input: { token: ref } });
  assert.deepEqual(preApp.hookSpecificOutput, { hookEventName: 'PreToolUse', updatedInput: { token: refValue } });
  assert.deepEqual(await pre({ tool_name: 'mcp__vault__put', tool_input: { token: 'x' } }), { continue: true });
  assert.deepEqual(await pre({ tool_name: 'mcp__orion__remember', tool_input: { fact: ref } }), { continue: true }, 'orion tools resolve refs themselves, or not at all');
  assert.deepEqual(
    await pre({ tool_name: 'mcp__desktop-control__computer_repl', tool_input: { code: `await computer.type("${ref}")` } }),
    { continue: true },
    'owned desktop-control tools must not receive plaintext secret substitution in PreToolUse'
  );
  assert.deepEqual(
    await pre({ tool_name: 'mcp__desktop-control__computer_action', tool_input: { action: 'type', text: ref } }),
    { continue: true }
  );
  const preDenied = await pre({ tool_name: 'mcp__vault__put', tool_input: { token: `dsr_${'2'.repeat(32)}` } });
  assert.equal(preDenied.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(hooks.PostToolUse[0].matcher, undefined, 'every tool output is checked');
  const postApp = await post({ tool_name: 'mcp__vault__put', tool_response: [{ type: 'text', text: `ok ${refValue}` }] });
  assert.deepEqual(postApp.hookSpecificOutput.updatedMCPToolOutput, [{ type: 'text', text: `ok ${SECRET_REDACTED}` }]);
  assert.deepEqual(await post({ tool_name: 'mcp__vault__put', tool_response: [{ type: 'text', text: 'ok' }] }), { continue: true });
  const postBash = await post({ tool_name: 'Bash', tool_response: { stdout: `Authorization: Bearer ${value}`, stderr: '', interrupted: false } });
  assert.deepEqual(postBash.hookSpecificOutput, {
    hookEventName: 'PostToolUse',
    updatedToolOutput: { stdout: `Authorization: Bearer ${SECRET_REDACTED}`, stderr: '', interrupted: false },
  }, 'a command printing a secret from its file is scrubbed before the model reads it');
  assert.deepEqual(await post({ tool_name: 'mcp__orion__read_thread', tool_response: [{ type: 'text', text: value }] }), { continue: true }, 'orion tools scrub their own results');
  assert.deepEqual(
    await post({ tool_name: 'mcp__desktop-control__computer_repl', tool_response: [{ type: 'text', text: value }] }),
    { continue: true },
    'desktop-control tools scrub their own results'
  );

  // Claude warm-session reuse: session creation and reuse lookup must compute identical optionsKey
  {
    const sampleModel = { id: 'claude:claude-sonnet-4-6', provider: 'claude', cliModel: 'claude-sonnet-4-6' };
    const sampleInput = { projectPath: testRoot, accessMode: 'full-access', reasoningEffort: 'medium' };
    const sdkOpts = claudeSdkOptionsForInput(sampleModel, sampleInput);
    const createdSession = createClaudeSdkSession({
      sender: { isDestroyed: () => false, send: () => {} },
      threadId: 'warm-reuse-thread',
      projectPath: testRoot,
      model: sampleModel,
      input: sampleInput,
    });
    const lookupKey1 = buildClaudeSessionOptionsKey(testRoot, sdkOpts);
    const lookupKey2 = buildClaudeSessionOptionsKey(testRoot, sdkOpts);
    assert.equal(createdSession.optionsKey, lookupKey1, 'created session optionsKey must match lookup key');
    assert.equal(lookupKey1, lookupKey2, 'two ordinary turns must produce identical optionsKey');
    const changedKey = buildClaudeSessionOptionsKey(testRoot, sdkOpts, {
      enabled: true,
      scopeMode: 'all',
      allowedApps: [],
      showHud: true,
      pauseOnTakeover: true,
      toolLoading: 'on-demand',
    });
    assert.notEqual(lookupKey1, changedKey, 'changing Desktop Control settings must invalidate optionsKey');
    createdSession.dispose?.();
  }
  await pre({ tool_name: 'mcp__vault__put', tool_use_id: 'call-short', tool_input: { pin: shortRef } });
  const postShort = await post({ tool_name: 'mcp__vault__put', tool_use_id: 'call-short', tool_response: [{ type: 'text', text: 'pin 42 ok' }] });
  assert.deepEqual(postShort.hookSpecificOutput.updatedMCPToolOutput, [{ type: 'text', text: `pin ${SECRET_REDACTED} ok` }], 'the short secret a call was handed is scrubbed from its output');
  assert.deepEqual(await post({ tool_name: 'mcp__vault__put', tool_use_id: 'call-short', tool_response: [{ type: 'text', text: 'pin 42 ok' }] }), { continue: true }, 'only for that call');

  // Files expire after 24 hours, swept hourly while the app runs.
  assert.match(String(await import('../src/main/secret-requests.js').then((m) => m.startSecretFileSweeps)), /setInterval/);
  const old = new Date(Date.now() - 25 * 60 * 60_000);
  await fs.utimes(file, old, old);
  assert.equal(await sweepExpiredSecretFiles(), 1);
  await assert.rejects(fs.stat(file));
  await fs.stat(pastedFile);

  // --- Bridge shim advertises identical tools and forwards calls ------------------------------
  const shimPath = path.join(testRoot, 'shim.cjs');
  await fs.writeFile(shimPath, shimSource);
  const socketPath = path.join(testRoot, 'bridge.sock');
  const bridgeServer = net.createServer(handleMcpBridgeConnection);
  await new Promise((resolve) => bridgeServer.listen(socketPath, resolve));
  mcpBridgeSessions.set('tok', { getSender: () => null, threadId: 't', projectPath: testRoot, projectId: 'p1', providerId: 'grok', accessMode: 'read-only' });
  const child = spawn(process.execPath, [shimPath, '--socket', socketPath, '--token', 'tok'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const replies = new Map();
  const waiters = new Map();
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const message = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      replies.set(message.id, message);
      waiters.get(message.id)?.(message);
    }
  });
  let nextId = 1;
  const call = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      waiters.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  try {
    const list = await call('tools/list', {});
    const shimTools = list.result.tools;
    for (const name of DURANGO_TOOL_NAMES) {
      const tool = shimTools.find((candidate) => candidate.name === name);
      assert.ok(tool, `shim lists ${name}`);
      assert.equal(tool.description, DURANGO_TOOL_DESCRIPTIONS[name], `${name} description matches durango-tools.js`);
      assert.deepEqual(tool.inputSchema, DURANGO_TOOL_INPUT_SCHEMAS[name], `${name} schema matches durango-tools.js`);
    }
    for (const name of USER_ACTION_TOOL_NAMES) {
      const tool = shimTools.find((candidate) => candidate.name === name);
      assert.ok(tool, `shim lists ${name}`);
      assert.equal(tool.description, USER_ACTION_TOOL_DESCRIPTIONS[name], `${name} description matches user-actions.js`);
      assert.deepEqual(tool.inputSchema, USER_ACTION_TOOL_INPUT_SCHEMAS[name], `${name} schema matches user-actions.js`);
    }
    for (const name of SECRET_TOOL_NAMES) {
      const tool = shimTools.find((candidate) => candidate.name === name);
      assert.ok(tool, `shim lists ${name}`);
      assert.equal(tool.description, SECRET_TOOL_DESCRIPTIONS[name], `${name} description matches secret-requests.js`);
      assert.deepEqual(tool.inputSchema, SECRET_TOOL_INPUT_SCHEMAS[name], `${name} schema matches secret-requests.js`);
    }
    for (const name of VISUAL_TOOL_NAMES) {
      const tool = shimTools.find((candidate) => candidate.name === name);
      assert.ok(tool, `shim lists ${name}`);
      assert.equal(tool.description, VISUAL_TOOL_DESCRIPTIONS[name], `${name} description matches visual-tools.js`);
      assert.deepEqual(tool.inputSchema, VISUAL_TOOL_INPUT_SCHEMAS[name], `${name} schema matches visual-tools.js`);
    }
    // Theme tools come from the app (`__tools`), after the shim's own.
    const themeNames = orionThemeToolNamesForAccessMode('read-only');
    const appNames = orionAppToolNamesForAccessMode('read-only');
    const notesNames = orionNotesToolNamesForAccessMode('read-only');
    const movieNames = orionMovieToolNamesForAccessMode('read-only');
    assert.deepEqual(
      shimTools.map((tool) => tool.name),
      [...ORION_BUILTIN_TOOL_NAMES, ...themeNames, ...appNames, 'project_notes', 'read_project_file', ...notesNames, ...movieNames]
    );

    // Creator Studio Movie Editor tools work over the bridge and honor read-only gating.
    const bridgeMovieList = await call('tools/call', { name: 'list_movie_canvases', arguments: {} });
    assert.notEqual(bridgeMovieList.result.isError, true);
    assert.match(bridgeMovieList.result.content[0].text, /Launch Trailer/);
    const bridgeMovieGet = await call('tools/call', { name: 'get_movie_canvas', arguments: { canvasId: 'latest' } });
    assert.notEqual(bridgeMovieGet.result.isError, true);
    assert.match(bridgeMovieGet.result.content[0].text, /Intro Hero/);
    assert.match(shimSource, /Movie Editor/, 'bridge shim server instructions classify Movie Editor tools');

    // Durango Notes tools work over the bridge and honor read-only gating.
    const bridgeNotesList = await call('tools/call', { name: 'list_notes', arguments: { query: 'roadmap' } });
    assert.notEqual(bridgeNotesList.result.isError, true);
    assert.match(bridgeNotesList.result.content[0].text, /Roadmap/);
    const bridgeNoteRead = await call('tools/call', { name: 'read_note', arguments: { title: 'Roadmap' } });
    assert.notEqual(bridgeNoteRead.result.isError, true);
    assert.match(bridgeNoteRead.result.content[0].text, /Ship full Durango Notes support/);
    const blockedCreate = await runNotesTool('create_note', { title: 'Blocked' }, { accessMode: 'read-only' });
    assert.equal(blockedCreate.ok, false);
    assert.match(blockedCreate.text, /Read only/);

    // Full write lifecycle against the mock Durango client.
    assert.equal(noteIdFromArgument('https://durango.sh/notes/note_abc'), 'note_abc');
    assert.equal(noteIdFromArgument('/notes/note_xyz'), 'note_xyz');
    const createdNote = await runNotesTool(
      'create_note',
      { title: 'Notes Spec', markdown: '# Spec', tags: ['docs'], projectName: 'durango' },
      { accessMode: 'full-access' }
    );
    assert.equal(createdNote.ok, true);
    assert.match(createdNote.text, /Created note: "Notes Spec"/);
    const createdId = /id: ([^,)]+)/.exec(createdNote.text)[1];
    assert.equal(
      (await runNotesTool('update_note', { noteId: createdId, sectionHeading: 'Log', sectionContent: '- Added' }, { accessMode: 'full-access' })).ok,
      true
    );
    assert.equal(
      (await runNotesTool('append_daily_note', { date: '2026-12-05', heading: 'Focus', content: '- Ship notes' }, { accessMode: 'full-access' })).ok,
      true
    );
    assert.equal(
      (await runNotesTool('move_note', { noteId: createdId, parentId: 'mock-note-roadmap' }, { accessMode: 'full-access' })).ok,
      true
    );
    assert.equal((await runNotesTool('archive_note', { noteId: createdId }, { accessMode: 'full-access' })).ok, true);
    assert.equal((await runNotesTool('restore_note', { noteId: createdId }, { accessMode: 'full-access' })).ok, true);
    assert.equal((await runNotesTool('archive_note', { noteId: createdId, permanent: true }, { accessMode: 'full-access' })).ok, true);
    assert.equal(
      (await runNotesTool('import_notes', { items: [{ externalId: 'ext-1', title: 'Imported', markdown: '# Hi' }] }, { accessMode: 'full-access' })).ok,
      true
    );
    assert.equal(NOTES_TOOL_NAMES.length, 9);

    // --- Creator Studio Movie Editor tools: routing, client streaming, Remotion workspace & publish ---
    assert.deepEqual([...MOVIE_READ_TOOL_NAMES], [...ORION_MOVIE_READ_TOOL_NAMES]);
    assert.deepEqual([...MOVIE_TOOL_NAMES], [...ORION_MOVIE_TOOL_NAMES]);
    assert.equal(MOVIE_TOOL_NAMES.length, 6);
    assert.equal(movieMcpToolDefinitions('read-only').length, 2);
    assert.equal(movieMcpToolDefinitions({ accessMode: 'read-only' }).length, 2);
    assert.equal(movieMcpToolDefinitions({ accessMode: 'full-access' }).length, 6);
    for (const name of MOVIE_READ_TOOL_NAMES) {
      assert.equal(isPreapprovedOrionTool(name, 'read-only'), true, `${name} pre-approved in read-only`);
      assert.ok(registered.some((entry) => entry.name === name), `Claude registers ${name} in read-only`);
    }
    for (const name of MOVIE_WRITE_TOOL_NAMES) {
      assert.equal(isPreapprovedOrionTool(name, 'read-only'), false, `${name} not pre-approved in read-only`);
      assert.equal(isPreapprovedOrionTool(name, 'workspace-write'), true, `${name} pre-approved in workspace-write`);
      assert.equal(registered.some((entry) => entry.name === name), false, `Claude omits ${name} in read-only`);
      const blocked = await runMovieTool(name, { filePath: '/tmp/a.mp4', name: 'x' }, { accessMode: 'read-only' });
      assert.equal(blocked.ok, false, `${name} refused in read-only`);
      assert.match(blocked.text, /Read only/);
    }
    // Claude registers all 6 movie tools in full-access.
    const movieClaudeRegistered = [];
    createOrionMcpServer(
      {
        createSdkMcpServer: (config) => config,
        tool: (name, description, schema, handler, extra) => {
          movieClaudeRegistered.push({ name, description, schema, handler, extra });
          return { name };
        },
      },
      { z },
      { threadId: 't-movie', projectPath: testRoot, accessMode: 'full-access', sender: null }
    );
    for (const def of movieMcpToolDefinitions({ accessMode: 'full-access' })) {
      const entry = movieClaudeRegistered.find((candidate) => candidate.name === def.name);
      assert.ok(entry, `Claude registers ${def.name} in full-access`);
      assert.equal(entry.description, def.description);
      assert.deepEqual(Object.keys(entry.schema).sort(), Object.keys(def.inputSchema.properties).sort());
    }

    // Canvas ID URL extraction.
    assert.equal(movieCanvasIdFromArgument('latest'), 'latest');
    assert.equal(movieCanvasIdFromArgument('https://durango.sh/studio/movie-editor/jx7abc123'), 'jx7abc123');
    assert.equal(movieCanvasIdFromArgument('https://durango.sh/studio/movie-editor/jx7abc123/'), 'jx7abc123');
    assert.equal(movieCanvasIdFromArgument('<https://durango.sh/studio/movie-editor/jx7abc123>'), 'jx7abc123');
    assert.equal(movieCanvasIdFromArgument('/studio/movie-editor/jx7abc123'), 'jx7abc123');
    assert.equal(movieCanvasIdFromArgument('https://durango.sh/movie-editor/jx7abc123'), 'jx7abc123');
    assert.equal(movieCanvasIdFromArgument('https://durango.sh/studio/movie-editor?canvas=canvas_789'), 'canvas_789');
    assert.equal(movieCanvasIdFromArgument('https://durango.sh/studio/movie-editor'), '');
    assert.equal(movieCanvasIdFromArgument('https://durango.sh/studio/movie/canvas_123'), 'canvas_123');
    assert.equal(movieCanvasIdFromArgument('https://durango.sh/studio?canvas=canvas_456'), 'canvas_456');

    // DurangoClient REST + streaming download/upload contract tests.
    {
      const moviePayload = Buffer.from('FAKE_MP4_STREAM_PAYLOAD_BYTES');
      const downloadDest = path.join(testRoot, 'client-dl', 'hero.mp4');
      const uploadSource = path.join(testRoot, 'client-upload.mp4');
      await fs.writeFile(uploadSource, moviePayload);

      const movieFixture = fixture({
        apiResponses: [
          (url, init) => {
            assert.equal(init.method, 'GET');
            assert.equal(url.pathname, '/api/v1/studio/movie/canvases');
            return json({ canvases: [{ id: 'cv_1', name: 'Demo', revision: 1 }] });
          },
          (url, init) => {
            assert.equal(init.method, 'POST');
            assert.equal(url.pathname, '/api/v1/studio/movie/canvases');
            assert.deepEqual(JSON.parse(init.body), { name: 'New Cut', aspect: '9:16', fps: 60 });
            return json({ canvas: { id: 'cv_2', name: 'New Cut', revision: 1 } }, { status: 201 });
          },
          (url, init) => {
            assert.equal(init.method, 'PATCH');
            assert.equal(url.pathname, '/api/v1/studio/movie/canvases/cv_2');
            assert.deepEqual(JSON.parse(init.body), { name: 'Renamed Cut', ops: [{ type: 'noop' }], expectedRevision: 1 });
            return json({ canvas: { id: 'cv_2', name: 'Renamed Cut', revision: 2 }, appliedOps: 1 });
          },
          (url, init) => {
            assert.equal(init.method, 'GET');
            assert.equal(url.pathname, '/api/v1/studio/movie/canvases/cv_2/media/shot_1');
            return new Response(moviePayload, {
              status: 200,
              headers: { 'content-type': 'video/mp4', 'content-length': String(moviePayload.length) },
            });
          },
          // Truncated Content-Length must fail and clean up .part file.
          () =>
            new Response(Buffer.from('short'), {
              status: 200,
              headers: { 'content-type': 'video/mp4', 'content-length': '9999' },
            }),
          (url, init) => {
            assert.equal(init.method, 'POST');
            assert.equal(url.pathname, '/api/v1/studio/movie/canvases/cv_2/publish/presign');
            assert.deepEqual(JSON.parse(init.body), {
              filename: 'client-upload.mp4',
              byteSize: moviePayload.length,
              contentType: 'video/mp4',
              name: 'Final Render',
              place: 'replace_cut',
              expectedRevision: 2,
            });
            return json({
              ok: true,
              canvasId: 'cv_2',
              uploadToken: 'pub_tok_desktop',
              method: 'single',
              partSize: moviePayload.length,
              partUrls: ['https://r2.durango.example/put/cv_2'],
              contentType: 'video/mp4',
              expiresAt: Date.now() + 60_000,
            });
          },
          async (url, init) => {
            assert.equal(init.method, 'PUT');
            assert.equal(url.toString(), 'https://r2.durango.example/put/cv_2');
            assert.equal(init.headers['content-type'], 'video/mp4');
            assert.equal(init.headers['content-length'], String(moviePayload.length));
            assert.ok(Buffer.isBuffer(init.body) || init.body instanceof Uint8Array, 'presigned publish sends exact Buffer slice for deterministic Content-Length');
            const received = Buffer.from(init.body);
            assert.deepEqual(received, moviePayload, 'presigned publish sends exact file bytes');
            return new Response(null, { status: 200, headers: { etag: '"desktop-etag"' } });
          },
          (url, init) => {
            assert.equal(init.method, 'POST');
            assert.equal(url.pathname, '/api/v1/studio/movie/canvases/cv_2/publish');
            assert.equal(init.headers['content-type'], 'application/json');
            assert.deepEqual(JSON.parse(init.body), {
              uploadToken: 'pub_tok_desktop',
              name: 'Final Render',
              place: 'replace_cut',
              filename: 'client-upload.mp4',
              expectedRevision: 2,
            });
            return json({
              ok: true,
              canvasId: 'cv_2',
              revision: 3,
              shot: { id: 'shot_pub', name: 'Final Render' },
              clipId: 'clip_pub',
              uploadId: 'up_1',
              mediaUrl: 'https://durango.example/api/v1/studio/movie/canvases/cv_2/media/shot_pub',
              url: 'https://durango.example/studio/movie/cv_2',
              duration: 12.5,
              width: 1080,
              height: 1920,
              aspectRatio: '9:16',
              hasAudio: true,
            });
          },
          (url, init) => {
            assert.equal(init.method, 'DELETE');
            assert.equal(url.pathname, '/api/v1/studio/movie/canvases/cv_2');
            return json({ deleted: true, id: 'cv_2' });
          },
        ],
      });

      assert.equal((await movieFixture.client.listMovieCanvases()).canvases[0].id, 'cv_1');
      assert.equal((await movieFixture.client.createMovieCanvas({ name: 'New Cut', aspect: '9:16', fps: 60 })).canvas.id, 'cv_2');
      assert.equal(
        (await movieFixture.client.patchMovieCanvas('cv_2', { name: 'Renamed Cut', ops: [{ type: 'noop' }], expectedRevision: 1 })).appliedOps,
        1
      );
      const downloaded = await movieFixture.client.downloadMovieCanvasMedia(
        '/api/v1/studio/movie/canvases/cv_2/media/shot_1',
        downloadDest
      );
      assert.equal(downloaded.bytes, moviePayload.length);
      assert.deepEqual(await fs.readFile(downloadDest), moviePayload);
      await assert.rejects(fs.stat(`${downloadDest}.part`), 'no leftover .part file after successful download');

      const badDest = path.join(testRoot, 'client-dl', 'truncated.mp4');
      await assert.rejects(
        movieFixture.client.downloadMovieCanvasMedia('/api/v1/studio/movie/canvases/cv_2/media/shot_bad', badDest),
        /Incomplete media download/
      );
      await assert.rejects(fs.stat(`${badDest}.part`), '.part file is removed after truncated download');
      await assert.rejects(
        movieFixture.client.downloadMovieCanvasMedia('https://evil.example/api/v1/studio/movie/canvases/x/media/y', badDest),
        /outside Durango/
      );

      const published = await movieFixture.client.publishMovieCanvasRender('cv_2', {
        filePath: uploadSource,
        name: 'Final Render',
        place: 'replace_cut',
        expectedRevision: 2,
      });
      assert.equal(published.ok, true);
      assert.equal(published.revision, 3);
      assert.deepEqual(await movieFixture.client.deleteMovieCanvas('cv_2'), { deleted: true, id: 'cv_2' });
    }

    // End-to-end tool lifecycle: create, apply_ops, pull (scaffold + traversal protection + incremental skip + force + resetTemplate), publish with .durango-movie.json auto-discovery.
    {
      const downloadCalls = [];
      const publishedCalls = [];
      const customCanvas = {
        id: 'canvas_local_test_99',
        name: 'Product Launch Video',
        revision: 4,
        updatedAt: '2026-12-08T14:00:00.000Z',
        summary: { aspect: '16:9', fps: 30, shotCount: 2, clipCount: 1, audioClipCount: 0, duration: 9 },
        url: 'https://durango.sh/studio/movie/canvas_local_test_99',
        project: {
          aspect: '16:9',
          fps: 30,
          shots: [{ id: 's1', kind: 'video', name: 'Hero', duration: 9 }],
          clips: [{ id: 'c1', itemId: 's1', duration: 9 }],
          audioClips: [],
          groups: [],
        },
        assets: [
          {
            itemId: 's1',
            kind: 'video',
            name: 'Hero',
            src: 'https://cdn.durango.sh/hero-v1.mp4',
            downloadable: true,
            downloadPath: '/api/v1/studio/movie/canvases/canvas_local_test_99/media/s1',
            extension: '.mp4',
            suggestedFilename: '../../escape/hero.mp4',
            duration: 9,
            aspectRatio: '16:9',
          },
          {
            itemId: 's_unavail',
            kind: 'video',
            name: 'Pending Gen',
            src: '',
            downloadable: false,
            downloadPath: null,
            extension: '.mp4',
            suggestedFilename: 'pending.mp4',
            reason: 'still rendering',
          },
        ],
      };
      const fakeMovieClient = {
        listMovieCanvases: async () => ({ canvases: [customCanvas] }),
        getMovieCanvas: async () => ({ canvas: structuredClone(customCanvas) }),
        createMovieCanvas: async (payload) => ({ canvas: { id: 'canvas_created', name: payload.name || 'Untitled', revision: 1, url: 'https://durango.sh/studio/movie/canvas_created' } }),
        patchMovieCanvas: async (id, payload) => {
          if (payload.expectedRevision === 999) {
            throw new DurangoError('api', 'Revision mismatch', { status: 409, apiCode: 'revision_conflict' });
          }
          return { canvas: { id, name: payload.name || customCanvas.name, revision: 5, url: customCanvas.url }, appliedOps: payload.ops?.length ?? 0 };
        },
        downloadMovieCanvasMedia: async (downloadPath, destFilePath) => {
          downloadCalls.push({ downloadPath, destFilePath });
          await fs.mkdir(path.dirname(destFilePath), { recursive: true });
          const bytes = Buffer.from(`bytes:${downloadPath}`);
          await fs.writeFile(destFilePath, bytes);
          return { path: destFilePath, bytes: bytes.length, contentType: 'video/mp4' };
        },
        publishMovieCanvasRender: async (canvasId, opts) => {
          publishedCalls.push({ canvasId, ...opts });
          return {
            ok: true,
            canvasId,
            revision: 6,
            shot: { id: 'shot_pub_1', name: opts.name || 'render' },
            clipId: 'clip_pub_1',
            uploadId: 'up_pub_1',
            mediaUrl: `https://durango.sh/api/v1/studio/movie/canvases/${canvasId}/media/shot_pub_1`,
            url: customCanvas.url,
            duration: 9,
            width: 1920,
            height: 1080,
            aspectRatio: '16:9',
            hasAudio: true,
          };
        },
      };

      const created = await runMovieTool('create_movie_canvas', { name: 'Teaser', aspect: '16:9', fps: 30 }, { accessMode: 'full-access', clientOverride: fakeMovieClient });
      assert.equal(created.ok, true);
      assert.match(created.text, /canvas_created/);

      const emptyOps = await runMovieTool('apply_movie_canvas_ops', { canvasId: 'canvas_local_test_99' }, { accessMode: 'full-access', clientOverride: fakeMovieClient });
      assert.equal(emptyOps.ok, false);
      const patched = await runMovieTool(
        'apply_movie_canvas_ops',
        { canvasId: 'canvas_local_test_99', name: 'Renamed Launch', ops: [{ type: 'reorder_clips' }], expectedRevision: 4 },
        { accessMode: 'full-access', clientOverride: fakeMovieClient }
      );
      assert.equal(patched.ok, true);
      assert.match(patched.text, /appliedOps: 1/);
      const conflict = await runMovieTool(
        'apply_movie_canvas_ops',
        { canvasId: 'canvas_local_test_99', name: 'Bad Rev', expectedRevision: 999 },
        { accessMode: 'full-access', clientOverride: fakeMovieClient }
      );
      assert.equal(conflict.ok, false);
      assert.match(conflict.text, /Revision mismatch/);

      const wsDir = path.join(testRoot, 'remotion-ws');
      const pulled1 = await runMovieTool('pull_movie_canvas', { canvasId: 'canvas_local_test_99', dir: wsDir }, { accessMode: 'full-access', clientOverride: fakeMovieClient });
      assert.equal(pulled1.ok, true);
      assert.equal(downloadCalls.length, 1);
      assert.equal(downloadCalls[0].destFilePath, path.join(wsDir, 'public', 'media', 'hero.mp4'), 'traversal filename sanitized into public/media/');
      assert.match(pulled1.text, /1 downloaded, 0 unchanged\/skipped, 1 unavailable/);
      assert.match(pulled1.text, /still rendering/);

      const remotionCfg = await fs.readFile(path.join(wsDir, 'remotion.config.ts'), 'utf8');
      assert.equal(/setChromiumOpenGlRenderer\s*\(\s*['"]swangle['"]/.test(remotionCfg), false, 'remotion.config.ts does not force swangle');
      const canvasJson = JSON.parse(await fs.readFile(path.join(wsDir, 'canvas.json'), 'utf8'));
      assert.equal(canvasJson.canvasId, 'canvas_local_test_99');
      assert.equal(canvasJson.media[0].staticFile, 'media/hero.mp4');
      assert.equal(canvasJson.media[0].path, 'public/media/hero.mp4');

      // User edits src/Cut.tsx; second pull preserves edits AND skips unchanged media.
      const cutPath = path.join(wsDir, 'src', 'Cut.tsx');
      const starter = await fs.readFile(cutPath, 'utf8');
      assert.match(starter, /durationOnTimeline/);
      assert.match(starter, /project\.logoShotId/);
      assert.match(starter, /project\.texts/);
      assert.match(starter, /project\.audioClips/);
      await fs.writeFile(cutPath, '// custom user edit\n', 'utf8');
      const pulled2 = await runMovieTool('pull_movie_canvas', { canvasId: 'canvas_local_test_99', dir: wsDir }, { accessMode: 'full-access', clientOverride: fakeMovieClient });
      assert.equal(pulled2.ok, true);
      assert.equal(downloadCalls.length, 1, 'unchanged media is skipped on incremental pull');
      assert.match(pulled2.text, /0 downloaded, 1 unchanged\/skipped/);
      assert.equal(await fs.readFile(cutPath, 'utf8'), '// custom user edit\n', 'existing Cut.tsx is preserved');

      // force: true re-downloads; resetTemplate: true restores Cut.tsx.
      const pulled3 = await runMovieTool(
        'pull_movie_canvas',
        { canvasId: 'canvas_local_test_99', dir: wsDir, force: true, resetTemplate: true },
        { accessMode: 'full-access', clientOverride: fakeMovieClient }
      );
      assert.equal(pulled3.ok, true);
      assert.equal(downloadCalls.length, 2, 'force: true re-downloads media');
      assert.match(await fs.readFile(cutPath, 'utf8'), /OffthreadVideo/, 'resetTemplate: true restores starter Cut.tsx');

      // publish_movie_render validates extension & auto-discovers canvasId from .durango-movie.json.
      const badExt = path.join(wsDir, 'out', 'not-video.txt');
      await fs.writeFile(badExt, 'hi', 'utf8');
      assert.equal((await runMovieTool('publish_movie_render', { filePath: badExt }, { accessMode: 'full-access', clientOverride: fakeMovieClient })).ok, false);
      const emptyMp4 = path.join(wsDir, 'out', 'empty.mp4');
      await fs.writeFile(emptyMp4, Buffer.alloc(0));
      assert.equal((await runMovieTool('publish_movie_render', { filePath: emptyMp4 }, { accessMode: 'full-access', clientOverride: fakeMovieClient })).ok, false);

      const nestedOut = path.join(wsDir, 'out', 'v2');
      await fs.mkdir(nestedOut, { recursive: true });
      const renderFile = path.join(nestedOut, 'final-cut.mp4');
      await fs.writeFile(renderFile, Buffer.from('REAL_RENDER_MP4'));
      const discovered = await discoverMovieWorkspaceManifest(nestedOut);
      assert.equal(discovered?.manifest?.canvasId, 'canvas_local_test_99');

      const pub = await runMovieTool(
        'publish_movie_render',
        { filePath: renderFile, name: 'Final Cut v2', place: 'cut_end' },
        { accessMode: 'full-access', clientOverride: fakeMovieClient }
      );
      assert.equal(pub.ok, true);
      assert.equal(publishedCalls.length, 1);
      assert.equal(publishedCalls[0].canvasId, 'canvas_local_test_99', 'auto-discovered canvasId from .durango-movie.json');
      assert.equal(publishedCalls[0].place, 'cut_end');
      assert.match(pub.text, /shotId: shot_pub_1/);
      assert.match(pub.text, /clipId: clip_pub_1/);
      assert.match(pub.text, /1920x1080/);

      // Slow/multipart upload continues in background past waitMsOverride, deduplicates
      // repeated filePath calls, and completes cleanly on follow-up { jobId } poll.
      let slowPublishStarts = 0;
      let finishSlowPublish;
      const slowClient = {
        ...fakeMovieClient,
        publishMovieCanvasRender: async (canvasId, opts, { onProgress } = {}) => {
          slowPublishStarts += 1;
          onProgress?.({ phase: 'uploading', uploadedBytes: 500, totalBytes: 1000, completedParts: 2, totalParts: 4, canvasId });
          return await new Promise((resolve) => {
            finishSlowPublish = () =>
              resolve({
                ok: true,
                canvasId,
                revision: 7,
                shot: { id: 'shot_slow_1', name: opts.name || 'slow' },
                clipId: 'clip_slow_1',
                url: customCanvas.url,
                duration: 12,
                width: 1080,
                height: 1920,
                aspectRatio: '9:16',
                hasAudio: true,
              });
          });
        },
      };
      const slowFile = path.join(nestedOut, 'slow-master.mp4');
      await fs.writeFile(slowFile, Buffer.alloc(1000, 1));
      const inProgress1 = await runMovieTool(
        'publish_movie_render',
        { filePath: slowFile, name: 'Slow Master', place: 'replace_cut' },
        { accessMode: 'full-access', clientOverride: slowClient, waitMsOverride: 25 }
      );
      assert.equal(inProgress1.ok, true);
      assert.match(inProgress1.text, /Upload in progress/);
      assert.match(inProgress1.text, /parts 2\/4/);
      const jobIdMatch = /jobId:\s*(pub_[a-f0-9]+)/.exec(inProgress1.text);
      assert.ok(jobIdMatch, 'progress text includes jobId');
      const slowJobId = jobIdMatch[1];

      // Calling again with the same filePath attaches to the existing job instead of restarting.
      const inProgress2 = await runMovieTool(
        'publish_movie_render',
        { filePath: slowFile, name: 'Slow Master', place: 'replace_cut' },
        { accessMode: 'full-access', clientOverride: slowClient, waitMsOverride: 25 }
      );
      assert.equal(inProgress2.ok, true);
      assert.equal(slowPublishStarts, 1, 'repeated filePath call deduplicates onto active job');
      assert.match(inProgress2.text, new RegExp(slowJobId));

      finishSlowPublish();
      const slowDone = await runMovieTool(
        'publish_movie_render',
        { jobId: slowJobId },
        { accessMode: 'full-access', clientOverride: slowClient, waitMsOverride: 1000 }
      );
      assert.equal(slowDone.ok, true);
      assert.match(slowDone.text, /shotId: shot_slow_1/);
      assert.match(slowDone.text, /1080x1920/);

      // Cancelling an in-progress job aborts the upload signal cleanly.
      let cancelSignalAborted = false;
      const cancelClient = {
        ...fakeMovieClient,
        publishMovieCanvasRender: async (_canvasId, _opts, { signal } = {}) =>
          await new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              cancelSignalAborted = true;
              reject(new Error('aborted'));
            });
          }),
      };
      const cancelStart = await runMovieTool(
        'publish_movie_render',
        { filePath: slowFile, name: 'Cancel Me', place: 'board' },
        { accessMode: 'full-access', clientOverride: cancelClient, waitMsOverride: 20 }
      );
      const cancelJobId = /jobId:\s*(pub_[a-f0-9]+)/.exec(cancelStart.text)?.[1];
      assert.ok(cancelJobId, 'cancelable job started');
      const cancelled = await runMovieTool(
        'publish_movie_render',
        { jobId: cancelJobId, cancel: true },
        { accessMode: 'full-access', clientOverride: cancelClient }
      );
      assert.equal(cancelled.ok, true);
      assert.equal(cancelSignalAborted, true, 'cancel: true aborts underlying upload signal');

      // Resumable multipart upload: surfaces err.cause & part number, forces fresh connection on retry,
      // saves completed part ETags across failures, and skips presign + completed parts on resume.
      {
        const resumeFile = path.join(nestedOut, 'resumable-master.mp4');
        const resumePayload = Buffer.concat([
          Buffer.from('PART_ONE_DATA_16'),
          Buffer.from('PART_TWO_DATA_16'),
          Buffer.from('PART_THREE_12!'),
        ]);
        await fs.writeFile(resumeFile, resumePayload);

        let presignCalls = 0;
        let part2Attempts = 0;
        let failPart2 = true;
        const putPartsSeen = [];
        const retryConnectionHeaders = [];
        let completedPayload = null;

        const resumeFetch = async (url, init = {}) => {
          const target = new URL(String(url));
          const urlStr = target.toString();
          if (target.pathname === '/api/desktop-auth/durango-key') {
            return json({ key: `dgo_key${1}`, keyId: 'key_1' }, { status: 201 });
          }
          if (target.pathname === '/api/v1/studio/movie/canvases/canvas_local_test_99/publish/presign') {
            presignCalls += 1;
            return json({
              ok: true,
              canvasId: 'canvas_local_test_99',
              uploadToken: 'tok_1',
              method: 'multipart',
              partSize: 16,
              partUrls: [
                'https://r2.durango.example/part/1',
                'https://r2.durango.example/part/2',
                'https://r2.durango.example/part/3',
              ],
              contentType: 'video/mp4',
              expiresAt: Date.now() + 60 * 60 * 1000,
            });
          }
          if (urlStr.startsWith('https://r2.durango.example/part/')) {
            const partNum = Number(urlStr.split('/').pop());
            putPartsSeen.push(partNum);
            if (partNum === 2) {
              part2Attempts += 1;
              if (part2Attempts > 1) retryConnectionHeaders.push(init.headers?.connection);
              if (failPart2) {
                const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
                throw new TypeError('fetch failed', { cause });
              }
            }
            return new Response(null, { status: 200, headers: { etag: `"etag-p${partNum}"` } });
          }
          if (target.pathname === '/api/v1/studio/movie/canvases/canvas_local_test_99/publish') {
            completedPayload = JSON.parse(init.body);
            return json({
              ok: true,
              canvasId: 'canvas_local_test_99',
              revision: 8,
              shot: { id: 'shot_resumed', name: 'Resumed Master' },
              clipId: 'clip_resumed',
              url: customCanvas.url,
              duration: 15,
              width: 1080,
              height: 1920,
              aspectRatio: '9:16',
              hasAudio: true,
            });
          }
          throw new Error(`Unexpected request in resume test: ${init?.method} ${urlStr}`);
        };
        let resumeStored = null;
        const resumeCreds = createDurangoCredentials({
          readSession: async () => session,
          readStored: async () => resumeStored,
          writeStored: async (value) => { resumeStored = value; },
          removeStored: async () => { resumeStored = null; },
          webOrigin: () => 'https://durango.example/',
          deviceName: 'test-mac',
          getDeviceId: async () => 'device-1',
          fetchImpl: resumeFetch,
        });
        const resumeRawClient = createDurangoClient({
          credentials: resumeCreds,
          readSession: async () => session,
          fetchImpl: resumeFetch,
          isPackaged: () => true,
          webOrigin: () => 'https://durango.example/',
        });
        const resumeClient = {
          ...fakeMovieClient,
          publishMovieCanvasRender: (cid, opts, callOpts) =>
            resumeRawClient.publishMovieCanvasRender(cid, opts, {
              ...callOpts,
              concurrency: 1,
              maxPartAttempts: 2,
              retryBaseDelayMs: 1,
            }),
        };

        // First call: part 1 succeeds & checkpoints, part 2 exhausts retries with ECONNRESET.
        const firstTry = await runMovieTool(
          'publish_movie_render',
          { filePath: resumeFile, name: 'Resumed Master', place: 'replace_cut' },
          { accessMode: 'full-access', clientOverride: resumeClient, waitMsOverride: 5000 }
        );
        assert.equal(firstTry.ok, false);
        assert.match(firstTry.text, /Storage upload failed/);
        assert.doesNotMatch(firstTry.text, /Durango Chat is unreachable/);
        assert.match(firstTry.text, /part 2\/3/);
        assert.match(firstTry.text, /ECONNRESET/);
        assert.match(firstTry.text, /1\/3 parts saved.*resume/);
        assert.equal(presignCalls, 1);
        assert.deepEqual(retryConnectionHeaders, ['close'], 'retry opens fresh connection');

        // Second call: part 2 now succeeds; must resume from saved checkpoint without re-presigning or re-uploading part 1.
        failPart2 = false;
        putPartsSeen.length = 0;
        const secondTry = await runMovieTool(
          'publish_movie_render',
          { filePath: resumeFile, name: 'Resumed Master', place: 'replace_cut' },
          { accessMode: 'full-access', clientOverride: resumeClient, waitMsOverride: 5000 }
        );
        assert.equal(secondTry.ok, true, `resume succeeded: ${secondTry.text}`);
        assert.equal(presignCalls, 1, 'resumed upload skips /publish/presign');
        assert.deepEqual(putPartsSeen, [2, 3], 'resumed upload skips already-uploaded part 1');
        assert.deepEqual(completedPayload?.parts, [
          { partNumber: 1, etag: '"etag-p1"' },
          { partNumber: 2, etag: '"etag-p2"' },
          { partNumber: 3, etag: '"etag-p3"' },
        ]);
      }
    }
    const notesTool = shimTools.find((candidate) => candidate.name === 'project_notes');
    assert.equal(notesTool.description, PROJECT_NOTES_TOOL_DESCRIPTION, 'project_notes description matches project-notes-tool.js');
    const shimNotes = await call('tools/call', { name: 'project_notes', arguments: {} });
    assert.equal(shimNotes.result.isError, true, 'the bridge routes project_notes (no reader here)');
    assert.match(shimNotes.result.content[0].text, /not available/);
    let bridgeRead = null;
    setProjectNotesReader(async (run) => {
      bridgeRead = run;
      return { name: 'Site', notes: [{ content: 'Use bun.', createdAt: 1 }], files: [] };
    });
    const bridgeNotes = await call('tools/call', { name: 'project_notes', arguments: {} });
    setProjectNotesReader(null);
    assert.notEqual(bridgeNotes.result.isError, true);
    assert.match(bridgeNotes.result.content[0].text, /- Use bun\./);
    assert.deepEqual(bridgeRead, { projectId: 'p1', projectPath: testRoot }, 'the bridge passes the run\'s project id');
    for (const name of themeNames) {
      const tool = shimTools.find((candidate) => candidate.name === name);
      assert.equal(tool.description, THEME_TOOL_DESCRIPTIONS[name], `${name} description matches theme-tools.js`);
      assert.deepEqual(tool.inputSchema, THEME_TOOL_INPUT_SCHEMAS[name], `${name} schema matches theme-tools.js`);
    }
    const shimVisual = await call('tools/call', { name: 'show_html', arguments: { html: '<p>x</p>', title: 'X' } });
    assert.equal(shimVisual.result.isError, true, 'the bridge routes show_html (no window here)');
    assert.match(shimVisual.result.content[0].text, /Describe it in your reply/);
    const shimAction = await call('tools/call', { name: 'request_user_action', arguments: { action: 'Log in' } });
    assert.equal(shimAction.result.isError, true, 'the bridge routes user actions (no window here)');
    assert.match(shimAction.result.content[0].text, /Ask in your reply/);
    const shimSecret = await call('tools/call', { name: 'request_secret', arguments: { label: 'Token', reason: 'Deploy.' } });
    assert.equal(shimSecret.result.isError, true, 'the bridge routes request_secret (no window here)');
    assert.match(shimSecret.result.content[0].text, /do not ask for it in chat/);
    const search = await call('tools/call', { name: 'search_chats', arguments: { query: 'onboarding' } });
    assert.equal(search.result.isError, false);
    assert.match(search.result.content[0].text, /Onboarding copy ideas/);
    const remember = await call('tools/call', { name: 'remember', arguments: { fact: 'x' } });
    assert.equal(remember.result.isError, true, 'bridge sessions carry their access mode');
    const bad = await call('tools/call', { name: 'read_chat', arguments: {} });
    assert.equal(bad.result.isError, true);
  } finally {
    child.kill();
    bridgeServer.close();
    mcpBridgeSessions.delete('tok');
  }

  // --- With --devices the shim also lists the device tools, mirroring device-tools.js ---------
  {
    const deviceSocketPath = path.join(testRoot, 'device-bridge.sock');
    const fakeImage = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' };
    // A stand-in desktop app: answers device_screenshot with content blocks,
    // device_list with text only, everything else through the real handler.
    const deviceBridge = net.createServer((socket) => {
      let pending = '';
      socket.on('data', (chunk) => {
        pending += chunk;
        let newline;
        while ((newline = pending.indexOf('\n')) !== -1) {
          const line = pending.slice(0, newline).trim();
          pending = pending.slice(newline + 1);
          if (!line) continue;
          const request = JSON.parse(line);
          const reply =
            request.tool === 'device_screenshot'
              ? { id: request.id, ok: true, text: 'shot', content: [fakeImage, { type: 'text', text: 'shot' }] }
              : { id: request.id, ok: false, text: `no ${request.tool}` };
          socket.write(`${JSON.stringify(reply)}\n`);
        }
      });
    });
    await new Promise((resolve) => deviceBridge.listen(deviceSocketPath, resolve));
    const deviceChild = spawn(process.execPath, [shimPath, '--socket', deviceSocketPath, '--token', 'tok-d', '--devices'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const deviceWaiters = new Map();
    let deviceBuffer = '';
    deviceChild.stdout.on('data', (chunk) => {
      deviceBuffer += chunk;
      let newline;
      while ((newline = deviceBuffer.indexOf('\n')) !== -1) {
        const message = JSON.parse(deviceBuffer.slice(0, newline));
        deviceBuffer = deviceBuffer.slice(newline + 1);
        deviceWaiters.get(message.id)?.(message);
      }
    });
    let deviceNextId = 1;
    const deviceCall = (method, params) =>
      new Promise((resolve) => {
        const id = deviceNextId++;
        deviceWaiters.set(id, resolve);
        deviceChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    try {
      const list = await deviceCall('tools/list', {});
      const names = list.result.tools.map((tool) => tool.name);
      assert.deepEqual(names, [...ORION_BUILTIN_TOOL_NAMES, ...DEVICE_TOOL_NAMES]);
      for (const name of DEVICE_TOOL_NAMES) {
        const tool = list.result.tools.find((candidate) => candidate.name === name);
        assert.equal(tool.description, DEVICE_TOOL_DESCRIPTIONS[name], `${name} description matches device-tools.js`);
        assert.deepEqual(tool.inputSchema, DEVICE_TOOL_INPUT_SCHEMAS[name], `${name} schema matches device-tools.js`);
      }
      const shot = await deviceCall('tools/call', { name: 'device_screenshot', arguments: {} });
      assert.equal(shot.result.isError, false);
      assert.deepEqual(shot.result.content, [fakeImage, { type: 'text', text: 'shot' }], 'content blocks pass through');
      const listed = await deviceCall('tools/call', { name: 'device_list', arguments: {} });
      assert.deepEqual(listed.result.content, [{ type: 'text', text: 'no device_list' }], 'text-only replies stay text');
      assert.equal(listed.result.isError, true);
    } finally {
      deviceChild.kill();
      deviceBridge.close();
    }
  }

  // The real bridge refuses device tools while the user has not allowed them.
  {
    const deviceSocket = new EventEmitter();
    const deviceWritten = [];
    deviceSocket.write = (data) => deviceWritten.push(JSON.parse(data));
    mcpBridgeSessions.set('tok-d2', { getSender: () => null, threadId: 't', projectPath: testRoot, accessMode: 'full-access' });
    handleMcpBridgeConnection(deviceSocket);
    deviceSocket.emit('data', Buffer.from(`${JSON.stringify({ id: 4, token: 'tok-d2', tool: 'device_open', args: {} })}\n`));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(deviceWritten[0].ok, false);
    assert.match(deviceWritten[0].text, /turned off/);
    assert.equal(deviceWritten[0].content, undefined, 'no content key on text replies');
    mcpBridgeSessions.delete('tok-d2');
  }

  // A bridge connection with no client installed still answers in text.
  setDurangoToolsClient(null);
  const fakeSocket = new EventEmitter();
  const written = [];
  fakeSocket.write = (data) => written.push(JSON.parse(data));
  mcpBridgeSessions.set('tok2', { getSender: () => null, threadId: 't', projectPath: testRoot, accessMode: 'full-access' });
  handleMcpBridgeConnection(fakeSocket);
  fakeSocket.emit('data', Buffer.from(`${JSON.stringify({ id: 9, token: 'tok2', tool: 'recall_memory', args: { query: 'q' } })}\n`));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(written[0].ok, false);
  assert.match(written[0].text, /Durango Chat is unavailable/);
  mcpBridgeSessions.delete('tok2');

  // spawn_subagent forwards an optional effort to the renderer and rejects a non-string one.
  const spawnSchema = registered.find((entry) => entry.name === 'spawn_subagent').schema;
  assert.ok(spawnSchema.effort, 'Claude spawn_subagent takes effort');
  assert.match(shimSource, /effort: \{\s*type: 'string'/, 'shim spawn_subagent takes effort');
  const spawnRequests = [];
  const spawnSocket = new EventEmitter();
  const spawnWritten = [];
  spawnSocket.write = (data) => spawnWritten.push(JSON.parse(data));
  mcpBridgeSessions.set('tok3', {
    getSender: () => ({ isDestroyed: () => false, send: (channel, payload) => spawnRequests.push({ channel, payload }) }),
    threadId: 't',
    projectPath: testRoot,
    accessMode: 'read-only',
  });
  handleMcpBridgeConnection(spawnSocket);
  spawnSocket.emit(
    'data',
    Buffer.from(
      `${JSON.stringify({ id: 1, token: 'tok3', tool: 'spawn_subagent', args: { model: 'gpt-6.1-sol', prompt: 'review', effort: 'high' } })}\n` +
        `${JSON.stringify({ id: 2, token: 'tok3', tool: 'spawn_subagent', args: { model: 'gpt-6.1-sol', prompt: 'review', effort: 3 } })}\n`
    )
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(spawnRequests.length, 1);
  assert.equal(spawnRequests[0].channel, 'orchestration:spawnRequest');
  assert.equal(spawnRequests[0].payload.effort, 'high');
  assert.equal(spawnWritten.length, 1);
  assert.equal(spawnWritten[0].id, 2);
  assert.match(spawnWritten[0].text, /optional string `effort`/);
  pendingSubagentSpawns.delete(spawnRequests[0].payload.spawnId);
  mcpBridgeSessions.delete('tok3');

  // --- Bridge shim exposes computer_* tools in auto & on-demand modes -------------------------
  {
    const cuaSocketPath = path.join(testRoot, 'cua-bridge.sock');
    const cuaServer = net.createServer(handleMcpBridgeConnection);
    await new Promise((resolve) => cuaServer.listen(cuaSocketPath, resolve));
    const spawnShim = (token) => {
      const proc = spawn(process.execPath, [shimPath, '--socket', cuaSocketPath, '--token', token], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      const pending = new Map();
      let buf = '';
      proc.stdout.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const msg = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          pending.get(msg.id)?.(msg);
        }
      });
      let seq = 1;
      const rpc = (method, params) =>
        new Promise((resolve) => {
          const id = seq++;
          pending.set(id, resolve);
          proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
      return { proc, rpc };
    };

    mcpBridgeSessions.set('tok-cua-auto', {
      getSender: () => null,
      threadId: 't-cua',
      projectPath: testRoot,
      providerId: 'codex',
      accessMode: 'full-access',
      desktopControl: { enabled: true, scopeMode: 'all', allowedApps: [], showHud: true, pauseOnTakeover: true, toolLoading: 'auto' },
    });
    mcpBridgeSessions.set('tok-cua-od', {
      getSender: () => null,
      threadId: 't-cua',
      projectPath: testRoot,
      providerId: 'codex',
      accessMode: 'full-access',
      desktopControl: { enabled: true, scopeMode: 'all', allowedApps: [], showHud: true, pauseOnTakeover: true, toolLoading: 'on-demand' },
    });

    const autoShim = spawnShim('tok-cua-auto');
    const odShim = spawnShim('tok-cua-od');
    try {
      const autoList = await autoShim.rpc('tools/list', {});
      const autoNames = autoList.result.tools.map((t) => t.name);
      for (const def of COMPUTER_TOOLS) {
        const listed = autoList.result.tools.find((t) => t.name === def.name);
        assert.ok(listed, `bridge lists ${def.name} in auto mode`);
        assert.equal(listed.description, def.description);
        assert.deepEqual(listed.inputSchema, def.inputSchema);
      }
      assert.equal(autoNames.includes('computer_repl'), true);

      const odList = await odShim.rpc('tools/list', {});
      const odNames = odList.result.tools.map((t) => t.name);
      assert.equal(odNames.includes('load_tools'), true, 'on-demand exposes load_tools');
      assert.equal(odNames.includes('computer_repl'), false, 'on-demand hides computer_repl until loaded');
      const loaded = await odShim.rpc('tools/call', { name: 'load_tools', arguments: { tools: ['computer_repl'] } });
      assert.equal(loaded.result.isError, false);
      assert.match(loaded.result.content[0].text, /computer_repl/);
      const odListAfter = await odShim.rpc('tools/list', {});
      assert.equal(odListAfter.result.tools.some((t) => t.name === 'computer_repl'), true);
    } finally {
      autoShim.proc.kill();
      odShim.proc.kill();
      cuaServer.close();
      mcpBridgeSessions.delete('tok-cua-auto');
      mcpBridgeSessions.delete('tok-cua-od');
    }
  }

  console.log('durango tools: ok');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await fs.rm(testRoot, { recursive: true, force: true });
  app.exit(process.exitCode ?? 0);
}
