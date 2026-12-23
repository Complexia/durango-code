import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  configureWorkspaceSync,
  initWorkspaceSync,
  shutdownWorkspaceSync,
  workspaceSyncNow,
} from '../src/main/workspace-sync.js';

// Workspace sync's thread pass against an in-memory server, the way the app
// wires it (readThreadsForSync from thread storage). No network, no profile.
//
// - After the storage upgrade, threads still at their migrated version are
//   synced under the hash the server already has (`syncHash`): nothing is
//   read or uploaded.
// - A changed thread is read and uploaded under the version actually read.
// - Changed threads are read a batch at a time, never all at once.
// - An unreadable thread is skipped; the rest still sync.
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const thread = (id, title = id) => ({
  id,
  projectId: 'project',
  title,
  status: 'done',
  modelId: 'claude:test',
  createdAt: '2026-11-01T00:00:00.000Z',
  messages: [{ id: `${id}-m`, role: 'user', content: 'hi', ts: '2026-11-01T00:00:01.000Z' }],
});

// "Disk": the index entries thread storage keeps, and the stored threads.
const entries = new Map();
const stored = new Map();
const unreadable = new Set();
const migrate = (id) => {
  // Before the upgrade the server stored sha256(JSON.stringify(thread)); the
  // migrated entry keeps that as its syncHash next to its new version hash.
  stored.set(id, thread(id));
  entries.set(id, { id, hash: sha(`${id}-v3`), syncHash: sha(JSON.stringify(stored.get(id))), transcriptBytes: 100 });
};
const save = (id, changes) => {
  stored.set(id, { ...stored.get(id), ...changes });
  // A save writes a new entry: a new version hash, and no syncHash.
  entries.set(id, { id, hash: sha(`${id}-${JSON.stringify(stored.get(id))}`), transcriptBytes: 100 });
};
for (let index = 0; index < 120; index += 1) migrate(`t${index}`);

// "Server": the hashes it holds per thread, seeded as before the upgrade.
const serverHashes = new Map([...entries.values()].map((entry) => [entry.id, entry.syncHash]));
const synced = [];
const uploaded = [];
let readCalls = [];
let brokenId;
let active = 0;
let peak = 0;
let readNotUploaded = 0;
let maxReadNotUploaded = 0;
let negotiateGzip = false;
let lastSyncAcceptEncodings = null;
const uploadRecords = [];
const confirmedRecords = [];
const summaryRecords = [];
const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, options = {}) => {
  const url = input.toString();
  const { pathname } = new URL(url);
  if (pathname === '/api/sync/state') {
    return json({ threads: [...serverHashes].map(([id, transcriptHash]) => ({ id, transcriptHash, totalTokens: 10 })) });
  }
  if (pathname === '/api/sync/snapshot') return json({ ok: true });
  if (pathname === '/api/sync/threads') {
    const parsed = JSON.parse(options.body);
    lastSyncAcceptEncodings = parsed.acceptEncodings ?? null;
    const { threads } = parsed;
    synced.push(...threads);
    // Uploads only for hashes the server doesn't have.
    const uploads = threads
      .filter((entry) => serverHashes.get(entry.id) !== entry.transcriptHash)
      .map((entry) => ({
        threadId: entry.id,
        url: `https://uploads.test/${entry.id}`,
        ...(negotiateGzip ? { contentEncoding: 'gzip' } : {}),
      }));
    // Hash matches need no upload: the batch is done with.
    readNotUploaded -= threads.length - uploads.length;
    return json({ uploads });
  }
  if (pathname === '/api/sync/threads/complete') {
    const parsed = JSON.parse(options.body);
    confirmedRecords.push(...parsed.uploads);
    summaryRecords.push(...(parsed.summaries ?? []));
    for (const upload of parsed.uploads) serverHashes.set(upload.threadId, upload.transcriptHash);
    return json({ ok: true });
  }
  if (url.startsWith('https://uploads.test/')) {
    const contentEncoding = options.headers?.['content-encoding'] ?? null;
    const decodedText =
      contentEncoding === 'gzip'
        ? zlib.gunzipSync(Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body)).toString('utf8')
        : String(options.body);
    const id = JSON.parse(decodedText).id;
    uploadRecords.push({
      id,
      contentEncoding,
      wireBytes: Buffer.isBuffer(options.body) ? options.body.length : Buffer.byteLength(String(options.body)),
      rawBytes: Buffer.byteLength(decodedText),
    });
    uploaded.push(id);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active--;
    readNotUploaded -= 1;
    return new Response(null, { status: id === brokenId ? 503 : 200 });
  }
  return new Response('{}', { status: 404 });
};

initWorkspaceSync({
  getWebUrl: () => 'https://durango.test',
  readSession: async () => ({ token: 'token', user: { id: 'user' } }),
  readStoreState: async () => ({ projects: [] }),
  readThreadsIndex: async () => ({ version: 3, entries: [...entries.values()] }),
  readThreadsByIds: async () => {
    throw new Error('sync reads through readThreadsForSync');
  },
  readThreadsForSync: async (ids) => {
    readCalls.push(ids);
    // Unreadable threads come back as errors: nothing of theirs is held.
    readNotUploaded += ids.filter((id) => !unreadable.has(id)).length;
    maxReadNotUploaded = Math.max(maxReadNotUploaded, readNotUploaded);
    return ids.map((id) => {
      const entry = entries.get(id);
      const version = entry.syncHash ?? entry.hash;
      return unreadable.has(id) ? { id, version, error: 'failed its checksum' } : { thread: stored.get(id), version };
    });
  },
  broadcast: () => {},
});
configureWorkspaceSync({ enabled: true, syncCode: false });

// The first pass after the upgrade: the server already has every thread.
await workspaceSyncNow();
assert.deepEqual(readCalls, [], 'a migrated profile whose server hashes match reads zero threads');
assert.deepEqual(uploaded, [], 'and uploads none');

// A rename gives that thread a new version (and drops its syncHash): only it
// is read and uploaded, under the version read.
save('t7', { title: 'Seven (renamed)' });
await workspaceSyncNow();
assert.deepEqual(readCalls, [['t7']]);
assert.deepEqual(uploaded, ['t7']);
assert.equal(synced.at(-1).transcriptHash, entries.get('t7').hash, 'the new version hash is what is synced');
assert.match(synced.at(-1).transcriptHash, /^[0-9a-f]{64}$/, "it satisfies the server's hash pattern");

// Unchanged again: nothing read.
readCalls = [];
await workspaceSyncNow();
assert.deepEqual(readCalls, []);

// Every thread changes: they are read in batches, each uploaded before the
// next is read; one unreadable thread is skipped and the rest still sync.
for (const id of entries.keys()) save(id, { status: 'idle' });
unreadable.add('t3');
uploaded.length = 0;
await workspaceSyncNow();
assert.ok(readCalls.length >= 3, 'read in several batches');
assert.ok(readCalls.every((ids) => ids.length <= 50), 'no batch over 50 threads');
assert.ok(maxReadNotUploaded <= 50, `at most one batch read and not yet uploaded (${maxReadNotUploaded})`);
assert.equal(uploaded.length, 119, 'every readable thread is uploaded');
assert.ok(!uploaded.includes('t3'), 'the unreadable one is skipped');

// An unhealthy object must not block later batches or replay successes.
unreadable.clear();
brokenId = 't49';
for (const id of entries.keys()) save(id, { status: 'done', title: 'new ' + id });
uploaded.length = 0;
const partial = await workspaceSyncNow();
assert.match(partial.lastError, /1 transcript upload/);
assert.ok(peak > 1 && peak <= 4);
assert.equal(uploaded.length, 120);
assert.equal(serverHashes.get('t119'), entries.get('t119').hash);
brokenId = undefined;
uploaded.length = 0;
assert.equal((await workspaceSyncNow()).lastError, null);
assert.deepEqual(uploaded, ['t49']);

// The version actually read is the one synced: a save between the index and
// the read is uploaded under its own hash.
readCalls = [];
save('t9', { title: 'Nine, once' });
const indexed = entries.get('t9');
save('t9', { title: 'Nine, twice' });
const indexOnce = entries.get('t9');
entries.set('t9', indexed);
initWorkspaceSync({
  getWebUrl: () => 'https://durango.test',
  readSession: async () => ({ token: 'token', user: { id: 'user' } }),
  readStoreState: async () => ({ projects: [] }),
  readThreadsIndex: async () => ({ version: 3, entries: [...entries.values()] }),
  readThreadsForSync: async (ids) => ids.map((id) => (id === 't9' ? { thread: stored.get(id), version: indexOnce.hash } : { thread: stored.get(id), version: entries.get(id).hash })),
  broadcast: () => {},
});
await workspaceSyncNow();
assert.equal(synced.at(-1).id, 't9');
assert.equal(synced.at(-1).title, 'Nine, twice');
assert.equal(synced.at(-1).transcriptHash, indexOnce.hash, 'uploaded under the hash of the version read, not the index');
assert.deepEqual(lastSyncAcceptEncodings, ['gzip'], 'desktop advertises gzip upload capability');
assert.equal(uploadRecords.at(-1)?.contentEncoding, null, 'legacy server receives plain uncompressed JSON');

// Server-negotiated gzip uploads compress the PUT body while confirming logical uncompressed size.
negotiateGzip = true;
uploadRecords.length = 0;
confirmedRecords.length = 0;
const repetitiveBody = 'hello world '.repeat(2000);
save('t10', {
  title: 'Ten compressed',
  messages: [{ id: 't10-m', role: 'agent', content: repetitiveBody, ts: '2026-11-01T00:00:02.000Z' }],
});
await workspaceSyncNow();
assert.equal(uploadRecords.length, 1);
assert.equal(uploadRecords[0].id, 't10');
assert.equal(uploadRecords[0].contentEncoding, 'gzip', 'negotiated upload sends content-encoding: gzip');
assert.ok(
  uploadRecords[0].wireBytes < uploadRecords[0].rawBytes / 4,
  `gzip should shrink repetitive transcript significantly (${uploadRecords[0].wireBytes} vs ${uploadRecords[0].rawBytes})`
);
assert.equal(
  confirmedRecords.at(-1)?.transcriptSize,
  uploadRecords[0].rawBytes,
  'complete call reports logical uncompressed transcriptSize'
);
negotiateGzip = false;

// Summaries written on this computer: only announced while turned on, and only
// for threads worth one. Delivery is covered by test-local-thread-summaries.mjs.
assert.ok(confirmedRecords.every((upload) => !('localSummary' in upload)), 'off by default');
const worked = [{ id: 'w', role: 'agent', content: 'Done.', changedFiles: [{ path: 'a.ts' }], ts: new Date().toISOString() }];
configureWorkspaceSync({ enabled: true, syncCode: false, summaries: { modelId: 'claude:small', reasoningEffort: null } });
confirmedRecords.length = 0;
save('t11', { messages: worked });
save('t12', { title: 'Twelve, nothing done' });
await workspaceSyncNow();
const announced = new Map(confirmedRecords.map((upload) => [upload.threadId, upload.localSummary]));
assert.deepEqual([announced.get('t11'), announced.get('t12')], [true, undefined]);
configureWorkspaceSync({ enabled: true, syncCode: false, summaries: null });
save('t11', { title: 'Eleven, renamed' });
await workspaceSyncNow();
assert.equal(confirmedRecords.at(-1).localSummary, undefined, 'turned off again');
assert.deepEqual(summaryRecords, [], 'nothing is summarized before the thread is quiet');

configureWorkspaceSync({ enabled: false });
shutdownWorkspaceSync();
console.log('Workspace sync thread pass checks passed.');
