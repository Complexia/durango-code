// Regression tests for remote thread transfer optimizations:
// - gzip-compressed single-shot & multi-chunk transfers with zip-bomb bounds
// - hash-chained tail-delta sync (append, in-place running tail, metadata-only,
//   and automatic full fallback on earlier-message mutation)
// - independent prefix chunk copying
//
//   node --no-warnings scripts/test-remote-thread-transfer.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const selfPath = fileURLToPath(import.meta.url);
const role = process.env.ORION_TRANSFER_TEST_ROLE;

if (role === 'host' || role === 'controller') {
  const { register } = await import('node:module');
  register('./remote-control-loader.mjs', import.meta.url);
  const engine = await import('../src/main/remote-control.js');

  const userId = 'user_transfer_test';
  const stubPrefix = 'stub-session:';
  const stubSession = `${stubPrefix}${userId}`;
  const proofDeps = {
    createRemotePairingProof: async ({ token: value, challenge, machineId }) => {
      const uid = String(value).startsWith(stubPrefix) ? String(value).slice(stubPrefix.length) : '';
      return Buffer.from(JSON.stringify({ userId: uid, challenge, machineId })).toString('base64url');
    },
    verifyRemotePairingProof: async ({ proof, challenge, machineId }) => {
      try {
        const payload = JSON.parse(Buffer.from(proof, 'base64url').toString('utf8'));
        return payload.challenge === challenge && payload.machineId === machineId ? payload.userId : null;
      } catch {
        return null;
      }
    },
  };
  const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

  if (role === 'host') {
    const stateFile = process.env.ORION_TRANSFER_STATE_FILE;
    const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    await engine.initRemoteControl({
      readSession: async () => ({ token: stubSession, user: { id: userId } }),
      readStoreState: async () => ({ projects: [{ id: 'p1', name: 'Demo', path: '/tmp/demo' }] }),
      readThreadsIndex: async () => {
        const s = readState();
        return {
          version: 3,
          entries: Object.entries(s.threads).map(([id, t]) => ({
            id,
            hash: s.versions[id],
            shell: { id, projectId: t.projectId, title: t.title, status: t.status },
          })),
        };
      },
      readThreadById: async (id) => readState().threads[id] ?? null,
      readThreadsFile: async () => ({ threads: Object.values(readState().threads) }),
      dispatchRendererCommand: async () => ({ ok: true }),
      broadcast: () => {},
      ...proofDeps,
    });
    const listenPort = Number(process.env.ORION_TRANSFER_LISTEN_PORT);
    await engine.configureRemoteControl({ enabled: true, allowIncoming: true, port: listenPort, connectionMode: 'direct' });
    const pairing = engine.startRemotePairing();
    const state = engine.getRemoteControlState();
    send({
      kind: 'ready',
      port: state.listeningPort ?? listenPort,
      code: pairing.code,
      machineId: state.machineId,
    });
    process.stdin.resume();
    process.stdin.on('end', async () => {
      await engine.shutdownRemoteControl();
      process.exit(0);
    });
  } else {
    const port = Number(process.env.ORION_TRANSFER_HOST_PORT);
    const code = process.env.ORION_TRANSFER_CODE;
    const stateFile = process.env.ORION_TRANSFER_STATE_FILE;
    const writeState = (next) => fs.writeFileSync(stateFile, JSON.stringify(next));

    await engine.initRemoteControl({
      readSession: async () => ({ token: stubSession, user: { id: userId } }),
      readStoreState: async () => ({ projects: [] }),
      readThreadsFile: async () => ({ threads: [] }),
      dispatchRendererCommand: async () => ({ ok: true }),
      broadcast: () => {},
      ...proofDeps,
    });
    await engine.configureRemoteControl({ enabled: true, allowIncoming: false, connectionMode: 'direct' });

    const paired = await engine.pairWithRemoteHost({ host: '127.0.0.1', port, code });
    assert.equal(paired.ok, true, `pairing failed: ${paired.error}`);
    const machineId = paired.machine.id;

    // 1) Medium compressible thread (> 40 KiB) -> fetched via gzip, returns deltaAnchor.
    const bigBody = 'The quick brown fox jumps over the lazy dog.\n'.repeat(1200);
    const baseThread = {
      id: 't-main',
      projectId: 'p1',
      title: 'Initial Title',
      status: 'done',
      messages: [
        { id: 'm1', role: 'user', content: 'prompt 1', ts: '2026-12-21T00:00:01Z' },
        { id: 'm2', role: 'agent', kind: 'agent-run', status: 'done', content: bigBody, ts: '2026-12-21T00:00:02Z' },
      ],
    };
    writeState({ threads: { 't-main': baseThread }, versions: { 't-main': 'v1' } });

    const r1 = await engine.fetchRemoteThread({ machineId, threadId: 't-main' });
    assert.equal(r1.ok, true);
    assert.equal(r1.thread?.messages?.length, 2);
    assert.equal(r1.thread.messages[1].content, bigBody);
    assert.equal(r1.storedVersion, 'v1');
    assert.equal(r1.deltaAnchor?.keepCount, 2);
    assert.equal(r1.deltaAnchor?.lastMessageId, 'm2');

    // 2) Same storedVersion -> unchanged fast-path.
    const rUnchanged = await engine.fetchRemoteThread({
      machineId,
      threadId: 't-main',
      knownVersion: r1.storedVersion,
      deltaAnchor: r1.deltaAnchor,
    });
    assert.equal(rUnchanged.ok, true);
    assert.equal(rUnchanged.unchanged, true);

    // 3) Metadata-only change (title + btwExchanges) -> tail delta with empty tailMessages!
    const metaThread = { ...baseThread, title: 'Renamed Title', btwExchanges: [{ id: 'b1', question: 'q', answer: 'a', status: 'done', askedAt: '2026-12-21T00:00:03Z' }] };
    writeState({ threads: { 't-main': metaThread }, versions: { 't-main': 'v2' } });
    const rMeta = await engine.fetchRemoteThread({
      machineId,
      threadId: 't-main',
      knownVersion: r1.storedVersion,
      deltaAnchor: r1.deltaAnchor,
    });
    assert.equal(rMeta.ok, true);
    assert.equal(rMeta.thread, undefined, 'metadata-only update should arrive as threadDelta');
    assert.equal(rMeta.threadDelta?.keepCount, 2);
    assert.deepEqual(rMeta.threadDelta?.tailMessages, []);
    assert.equal(rMeta.threadDelta?.title, 'Renamed Title');
    assert.equal(rMeta.threadDelta?.btwExchanges?.length, 1);
    assert.deepEqual(rMeta.deltaAnchor, r1.deltaAnchor);

    // 4) New turn appended (settled user + running agent) -> tail delta advances keepCount to 3!
    const streamingThread = {
      ...metaThread,
      status: 'running',
      messages: [
        ...metaThread.messages,
        { id: 'm3', role: 'user', content: 'follow up', ts: '2026-12-21T00:00:04Z' },
        { id: 'm4', role: 'agent', kind: 'agent-run', status: 'running', content: 'working...', ts: '2026-12-21T00:00:05Z' },
      ],
    };
    writeState({ threads: { 't-main': streamingThread }, versions: { 't-main': 'v3' } });
    const rStream = await engine.fetchRemoteThread({
      machineId,
      threadId: 't-main',
      knownVersion: rMeta.storedVersion,
      deltaAnchor: rMeta.deltaAnchor,
    });
    assert.equal(rStream.ok, true);
    assert.equal(rStream.threadDelta?.keepCount, 2);
    assert.deepEqual(
      rStream.threadDelta?.tailMessages.map((m) => m.id),
      ['m3', 'm4']
    );
    assert.equal(rStream.deltaAnchor?.keepCount, 3, 'settled m3 advances deltaAnchor while running m4 stays outside');
    assert.equal(rStream.deltaAnchor?.lastMessageId, 'm3');

    // 5) Running m4 grows huge (> 20 KiB, compressible) and finishes -> gzipped tail delta sends ONLY m4!
    const finishedTail = 'final report line\n'.repeat(2000);
    const finishedThread = {
      ...streamingThread,
      status: 'done',
      messages: [
        ...streamingThread.messages.slice(0, 3),
        { id: 'm4', role: 'agent', kind: 'agent-run', status: 'done', content: finishedTail, ts: '2026-12-21T00:00:05Z' },
      ],
    };
    writeState({ threads: { 't-main': finishedThread }, versions: { 't-main': 'v4' } });
    const rFinish = await engine.fetchRemoteThread({
      machineId,
      threadId: 't-main',
      knownVersion: rStream.storedVersion,
      deltaAnchor: rStream.deltaAnchor,
    });
    assert.equal(rFinish.ok, true);
    assert.equal(rFinish.threadDelta?.keepCount, 3);
    assert.equal(rFinish.threadDelta?.tailMessages.length, 1);
    assert.equal(rFinish.threadDelta?.tailMessages[0].id, 'm4');
    assert.equal(rFinish.threadDelta?.tailMessages[0].content, finishedTail);
    assert.equal(rFinish.deltaAnchor?.keepCount, 4);
    assert.equal(rFinish.deltaAnchor?.lastMessageId, 'm4');

    // 6) Mutating an earlier settled message forces automatic full thread fallback!
    const mutatedThread = {
      ...finishedThread,
      messages: [
        { ...finishedThread.messages[0], content: 'prompt 1 (edited)' },
        ...finishedThread.messages.slice(1),
      ],
    };
    writeState({ threads: { 't-main': mutatedThread }, versions: { 't-main': 'v5' } });
    const rMutated = await engine.fetchRemoteThread({
      machineId,
      threadId: 't-main',
      knownVersion: rFinish.storedVersion,
      deltaAnchor: rFinish.deltaAnchor,
    });
    assert.equal(rMutated.ok, true);
    assert.equal(rMutated.threadDelta, undefined, 'mutated prefix must fall back to full thread');
    assert.equal(rMutated.thread?.messages?.[0]?.content, 'prompt 1 (edited)');
    assert.equal(rMutated.deltaAnchor?.keepCount, 4);

    // 7) Giant > 9 MiB compressible thread -> compresses to < 100 KiB and arrives in one shot!
    const giantCompressible = '0123456789abcdef\n'.repeat(600_000); // ~10.2 MiB
    const giantThread = {
      id: 't-giant',
      projectId: 'p1',
      title: 'Giant Compressible',
      status: 'done',
      messages: [{ id: 'g1', role: 'agent', status: 'done', content: giantCompressible, ts: '2026-12-21T00:00:06Z' }],
    };
    // 8) Giant > 5 MiB incompressible (high-entropy base64) thread -> chunked transfer!
    const randomBlob = crypto.randomBytes(4_500_000).toString('base64'); // ~6.0 MiB incompressible
    const incompressibleThread = {
      id: 't-random',
      projectId: 'p1',
      title: 'Giant Random',
      status: 'done',
      messages: [
        { id: 'r1', role: 'agent', status: 'done', content: randomBlob, ts: '2026-12-21T00:00:07Z' },
        { id: 'r2', role: 'agent', status: 'done', content: randomBlob.slice(0, 3_500_000), ts: '2026-12-21T00:00:08Z' },
      ],
    };
    writeState({
      threads: { 't-main': mutatedThread, 't-giant': giantThread, 't-random': incompressibleThread },
      versions: { 't-main': 'v5', 't-giant': 'vg1', 't-random': 'vr1' },
    });

    const rGiant = await engine.fetchRemoteThread({ machineId, threadId: 't-giant' });
    assert.equal(rGiant.ok, true);
    assert.equal(rGiant.thread?.messages?.[0]?.content.length, giantCompressible.length);

    const rRandom = await engine.fetchRemoteThread({ machineId, threadId: 't-random' });
    assert.equal(rRandom.ok, true);
    assert.equal(rRandom.thread?.messages?.[0]?.content, randomBlob);
    assert.equal(rRandom.thread?.messages?.[1]?.content.length, 3_500_000);

    await engine.shutdownRemoteControl();
    send({ kind: 'done' });
    process.exit(0);
  }
} else {
  // Parent process: unit tests for thread-transfer.js + end-to-end host/controller test.
  const { register } = await import('node:module');
  register('./remote-control-loader.mjs', import.meta.url);
  const transfer = await import('../src/main/remote/thread-transfer.js');
  const { THREAD_CHUNK_BYTES } = await import('../src/main/remote/state.js');

  // Unit 1: gzip round-trip & zip-bomb maxOutputLength protection.
  const payload = Buffer.from('A'.repeat(200_000), 'utf8');
  const compressed = await transfer.compressThreadPayload(payload);
  assert.ok(compressed.length < 1_500, `expected high compression ratio, got ${compressed.length}`);
  const restored = await transfer.decompressThreadPayload(compressed, { maxOutputLength: 250_000 });
  assert.equal(restored.equals(payload), true);
  await assert.rejects(
    () => transfer.decompressThreadPayload(compressed, { maxOutputLength: 64_000 }),
    /larger|output|limit|length|ERR_BUFFER_TOO_LARGE/i,
    'decompressThreadPayload must enforce maxOutputLength against zip bombs'
  );

  // Unit 2: stablePrefixCount & rolling hash-chain delta anchor equivalence.
  const m1 = { id: 'm1', role: 'user', content: 'hi' };
  const m2 = { id: 'm2', role: 'agent', status: 'done', content: 'hello' };
  const m3 = { id: 'm3', role: 'user', content: 'next' };
  const m4Running = { id: 'm4', role: 'agent', status: 'running', content: 'partial' };
  const m4Done = { id: 'm4', role: 'agent', status: 'done', content: 'complete' };
  assert.equal(transfer.stablePrefixCount([m1, m2, m3, m4Running]), 3);
  assert.equal(transfer.stablePrefixCount([m1, m4Running, m2]), 1);
  assert.equal(transfer.stablePrefixCount([m1, m2]), 2);

  const a2 = transfer.buildThreadDeltaAnchor([m1, m2]);
  assert.equal(a2.keepCount, 2);
  const a3FromScratch = transfer.buildThreadDeltaAnchor([m1, m2, m3, m4Running]);
  const a3Advanced = transfer.advanceThreadDeltaAnchor(a2, [m3, m4Running]);
  assert.deepEqual(a3Advanced, a3FromScratch, 'incremental hash chain matches full prefix digest');
  const a4FromScratch = transfer.buildThreadDeltaAnchor([m1, m2, m3, m4Done]);
  const a4Advanced = transfer.advanceThreadDeltaAnchor(a3Advanced, [m4Done]);
  assert.deepEqual(a4Advanced, a4FromScratch);

  // Unit 3: tryBuildThreadDelta accepts matching prefix and rejects mutations/shrinks.
  const deltaOk = transfer.tryBuildThreadDelta({ id: 't', title: 'T', messages: [m1, m2, m3] }, a2);
  assert.equal(deltaOk?.keepCount, 2);
  assert.deepEqual(deltaOk?.tailMessages, [m3]);
  assert.equal(
    transfer.tryBuildThreadDelta({ id: 't', title: 'T', messages: [{ ...m1, content: 'changed' }, m2, m3] }, a2),
    null
  );
  assert.equal(transfer.tryBuildThreadDelta({ id: 't', title: 'T', messages: [m1] }, a2), null);
  assert.equal(
    transfer.tryBuildThreadDelta({ id: 't', title: 'T', messages: [undefined, m2, m3] }, a2),
    null,
    'sparse/undefined message slots must fall back to full transfer instead of throwing'
  );

  // Unit 4: splitPrefixChunks copies independent chunk buffers.
  const twoChunksPlus = Buffer.alloc(THREAD_CHUNK_BYTES * 2 + 17, 0x41);
  const split = transfer.splitPrefixChunks(twoChunksPlus);
  assert.equal(split.length, 2);
  assert.equal(split[0].length, THREAD_CHUNK_BYTES);
  twoChunksPlus[0] = 0x5a;
  assert.equal(split[0][0], 0x41, 'splitPrefixChunks must not alias the original buffer slab');

  // Unit 5: sanitizeDeltaAnchor rejects malformed inputs.
  assert.equal(transfer.sanitizeDeltaAnchor({ keepCount: 0, lastMessageId: 'a', prefixDigest: 'x' }), null);
  assert.equal(transfer.sanitizeDeltaAnchor({ keepCount: 1, lastMessageId: '', prefixDigest: 'x' }), null);
  assert.equal(transfer.sanitizeDeltaAnchor({ keepCount: 1.5, lastMessageId: 'a', prefixDigest: 'x' }), null);
  assert.deepEqual(transfer.sanitizeDeltaAnchor({ keepCount: 2, lastMessageId: 'm2', prefixDigest: 'abc' }), {
    keepCount: 2,
    lastMessageId: 'm2',
    prefixDigest: 'abc',
  });

  // End-to-end loopback TCP host <-> controller transfer suite.
  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-transfer-test-'));
  const stateFile = path.join(tmpDir, 'host-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ threads: {}, versions: {} }));
  const hostProc = spawn(process.execPath, ['--no-warnings', selfPath], {
    env: {
      ...process.env,
      ORION_TRANSFER_TEST_ROLE: 'host',
      ORION_TRANSFER_LISTEN_PORT: String(freePort),
      ORION_TEST_USERDATA: path.join(tmpDir, 'host-ud'),
      ORION_TRANSFER_STATE_FILE: stateFile,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let hostStderr = '';
  hostProc.stderr.on('data', (d) => {
    hostStderr += d.toString();
  });

  const ready = await new Promise((resolve, reject) => {
    let buf = '';
    const timeout = setTimeout(() => reject(new Error(`host startup timed out: ${hostStderr}`)), 15_000);
    hostProc.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timeout);
        resolve(JSON.parse(buf.slice(0, nl)));
      }
    });
    hostProc.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`host exited early (${code}): ${hostStderr}`));
    });
  });

  const ctrlProc = spawn(process.execPath, ['--no-warnings', selfPath], {
    env: {
      ...process.env,
      ORION_TRANSFER_TEST_ROLE: 'controller',
      ORION_TEST_USERDATA: path.join(tmpDir, 'ctrl-ud'),
      ORION_TRANSFER_HOST_PORT: String(ready.port),
      ORION_TRANSFER_CODE: ready.code,
      ORION_TRANSFER_STATE_FILE: stateFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ctrlStderr = '';
  let ctrlStdout = '';
  ctrlProc.stderr.on('data', (d) => {
    ctrlStderr += d.toString();
  });
  ctrlProc.stdout.on('data', (d) => {
    ctrlStdout += d.toString();
  });

  try {
    const exitCode = await new Promise((resolve) => ctrlProc.once('exit', resolve));
    assert.equal(exitCode, 0, `controller failed (${exitCode}):\nstdout: ${ctrlStdout}\nstderr: ${ctrlStderr}\nhost stderr: ${hostStderr}`);
    assert.ok(ctrlStdout.includes('"kind":"done"'));
  } finally {
    hostProc.stdin.end();
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        hostProc.kill('SIGKILL');
        resolve();
      }, 3_000);
      hostProc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('Remote thread transfer (gzip + tail-delta + fallback) tests passed.');
}
