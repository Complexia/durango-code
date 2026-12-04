import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CLAUDE_CONNECTORS_TIP,
  connectedConnectorsOf,
  connectorsStillConnectingNote,
  createClaudeConnectorStore,
  isClaudeAiConnector,
  isRemoteMcpServer,
  readConnectors,
  waitForConnectors,
} from '../src/main/claude-connectors.js';

const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-claude-connectors-test-'));
const storeFile = path.join(testRoot, 'claude-connectors.json');

const gmail = (status = 'connected') => ({
  name: 'claude.ai Gmail',
  status,
  scope: 'claudeai',
  config: { type: 'claudeai-proxy', url: 'https://gmail.mcp.claude.com/mcp' },
});
const cal = (status = 'connected') => ({
  name: 'claude.ai Google Calendar',
  status,
  scope: 'claudeai',
  config: { type: 'claudeai-proxy', url: 'https://gcal.mcp.claude.com/mcp' },
});
const linear = (status = 'connected') => ({
  name: 'linear-http',
  status,
  scope: 'project',
  config: { type: 'http', url: 'https://mcp.linear.app/mcp' },
});
const notionOnDemand = (status = 'connected') => ({
  name: 'durango-notion',
  status,
  scope: 'dynamic',
  config: { type: 'http', url: 'https://durango.sh/api/mcp/notion' },
});
const localStdio = (status = 'connected') => ({
  name: 'railway',
  status,
  scope: 'user',
  config: { type: 'stdio', command: 'railway' },
});
const sdkServer = (status = 'connected') => ({
  name: 'orion',
  status,
  scope: 'sdk',
  config: { type: 'sdk' },
});

try {
  // 1. Server classification and filtering
  assert.equal(isClaudeAiConnector(gmail()), true);
  assert.equal(isClaudeAiConnector(linear()), false);
  assert.equal(isRemoteMcpServer(gmail()), true);
  assert.equal(isRemoteMcpServer(linear()), true);
  assert.equal(isRemoteMcpServer(localStdio()), false);
  assert.equal(isRemoteMcpServer(sdkServer()), false);

  const sampleStatuses = [gmail(), cal(), linear(), notionOnDemand(), localStdio(), sdkServer(), gmail('pending')];
  assert.deepEqual(
    connectedConnectorsOf(sampleStatuses, { exclude: ['durango-notion'] }),
    ['claude.ai Gmail', 'claude.ai Google Calendar', 'linear-http']
  );
  assert.deepEqual(
    connectedConnectorsOf(sampleStatuses, { exclude: ['durango-notion'], claudeAiOnly: true }),
    ['claude.ai Gmail', 'claude.ai Google Calendar']
  );

  // 2. Connector store: persists account-wide claude.ai connectors, isolates per-thread HTTP servers, excludes on-demand
  const storeA = createClaudeConnectorStore({ getFilePath: () => storeFile, maxThreads: 2 });
  assert.deepEqual(storeA.expectedFor('thread-1'), []);

  storeA.record('thread-1', [gmail(), cal(), linear(), notionOnDemand(), localStdio(), sdkServer()], {
    exclude: ['durango-notion'],
  });
  await storeA.flush();

  assert.deepEqual(storeA.expectedFor('thread-1'), [
    'claude.ai Gmail',
    'claude.ai Google Calendar',
    'linear-http',
  ]);
  // Another thread sees the account-wide claude.ai connectors, not thread-1's project HTTP server.
  assert.deepEqual(storeA.expectedFor('thread-2'), ['claude.ai Gmail', 'claude.ai Google Calendar']);

  // Persisted on disk so a new store (app restart) still waits for claude.ai connectors.
  const storeB = createClaudeConnectorStore({ getFilePath: () => storeFile, maxThreads: 2 });
  assert.deepEqual(storeB.expectedFor('thread-from-yesterday'), [
    'claude.ai Gmail',
    'claude.ai Google Calendar',
  ]);

  // Recording the exact same claude.ai list does not rewrite the file.
  const mtimeBefore = (await fs.stat(storeFile)).mtimeMs;
  await new Promise((r) => setTimeout(r, 20));
  storeB.record('thread-2', [gmail(), cal()]);
  await storeB.flush();
  const mtimeAfter = (await fs.stat(storeFile)).mtimeMs;
  assert.equal(mtimeAfter, mtimeBefore, 'unchanged claude.ai connector list avoids unnecessary disk writes');

  // Disconnecting Gmail in claude.ai clears it across all threads and updates disk.
  storeB.record('thread-2', [cal()]);
  await storeB.flush();
  assert.deepEqual(storeB.expectedFor('thread-1'), ['claude.ai Google Calendar']);
  const storeC = createClaudeConnectorStore({ getFilePath: () => storeFile });
  assert.deepEqual(storeC.expectedFor('thread-any'), ['claude.ai Google Calendar']);

  // Per-thread non-claude.ai remote server LRU eviction honors maxThreads.
  const lruStore = createClaudeConnectorStore({ maxThreads: 2 });
  lruStore.record('t1', [{ name: 'srv-1', status: 'connected', config: { type: 'http' } }]);
  lruStore.record('t2', [{ name: 'srv-2', status: 'connected', config: { type: 'http' } }]);
  lruStore.record('t3', [{ name: 'srv-3', status: 'connected', config: { type: 'http' } }]);
  assert.deepEqual(lruStore.expectedFor('t1'), [], 'oldest per-thread remote server evicted');
  assert.deepEqual(lruStore.expectedFor('t2'), ['srv-2']);
  assert.deepEqual(lruStore.expectedFor('t3'), ['srv-3']);

  // 3. waitForConnectors waits until claude.ai connectors appear and connect
  let pollCount = 0;
  let clock = 0;
  const waited = await waitForConnectors({
    query: {
      mcpServerStatus: async () => {
        pollCount += 1;
        if (pollCount === 1) return [localStdio('pending')];
        if (pollCount === 2) return [localStdio('pending'), gmail('pending')];
        return [localStdio('pending'), gmail('connected')];
      },
    },
    names: ['claude.ai Gmail'],
    timeoutMs: 10_000,
    pollMs: 150,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  assert.deepEqual(waited, { waitedMs: 300, missing: [], aborted: false });

  // readConnectors returns null when mcpServerStatus is absent
  assert.equal(await readConnectors({}), null);
  assert.deepEqual(
    await readConnectors({ mcpServerStatus: async () => [gmail(), notionOnDemand()] }, { exclude: ['durango-notion'] }),
    ['claude.ai Gmail']
  );

  // 4. Context-specific fallback notes + compact system prompt tip
  assert.match(
    connectorsStillConnectingNote(['claude.ai Gmail'], { context: 'session' }),
    /not connected yet as this session starts: claude\.ai Gmail\.[\s\S]*ToolSearch/
  );
  assert.match(
    connectorsStillConnectingNote(['claude.ai Gmail']),
    /not connected yet as this reply starts: claude\.ai Gmail\.[\s\S]*ToolSearch/
  );
  assert.equal(connectorsStillConnectingNote([], { context: 'session' }), '');
  assert.match(CLAUDE_CONNECTORS_TIP, /ToolSearch/);

  console.log('Claude connector readiness checks passed.');
} finally {
  await fs.rm(testRoot, { recursive: true, force: true });
}
