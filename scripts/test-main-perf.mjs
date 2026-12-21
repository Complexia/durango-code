import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAgentChunkBatcher } from '../src/main/chunk-batcher.js';
import {
  captureGitChangeSnapshot,
  clearRecentGitSnapshots,
  getFileSignature,
  getLineCount,
  getRecentGitSnapshot,
  parseGitStatusOutput,
  readNumstatMap,
  readGitStatusEntries,
  summarizeChangedFilesWithSnapshot,
} from '../src/main/git-utils.js';
import {
  redactSecrets,
  saveSecretRef,
  sweepExpiredSecretFiles,
} from '../src/main/secret-requests.js';
import { createProviderSignInWatch } from '../src/main/provider-sign-in-watch.js';
import {
  createDeployWatcher,
  inspectDeployProject,
} from '../src/main/durango-deploy-watcher.js';
import { createUsageStore } from '../src/main/usage-stats.js';
import { createDesktopPerfMonitor } from '../src/main/desktop-performance.js';
import { enableMainCompileCache, resolveCompileCacheDir } from '../src/main/compile-cache.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 1. Chunk batching: coalesces adjacent chunk & subagent-chunk events, flushes
// strictly before any non-chunk event, respects max buffer and timer flush.
{
  const delivered = [];
  const targetA = { id: 'win-a' };
  const targetB = { id: 'win-b' };
  const batcher = createAgentChunkBatcher({
    deliver: (target, event) => delivered.push({ target, event }),
    flushIntervalMs: 20,
    maxBufferedChars: 16,
  });

  batcher.push(targetA, { runId: 'r1', threadId: 't1', type: 'chunk', chunk: 'Hel' });
  batcher.push(targetA, { runId: 'r1', threadId: 't1', type: 'chunk', chunk: 'lo ' });
  batcher.push(targetA, { runId: 'r1', threadId: 't1', type: 'subagent-chunk', subagentId: 's1', providerId: 'codex', chunk: 'sub-' });
  batcher.push(targetA, { runId: 'r1', threadId: 't1', type: 'subagent-chunk', subagentId: 's1', providerId: 'codex', chunk: '1' });
  assert.equal(delivered.length, 0, 'chunks remain buffered before timer/barrier');

  // Non-chunk event flushes pending chunks for that run immediately before itself.
  batcher.push(targetA, { runId: 'r1', threadId: 't1', type: 'activity', activity: { type: 'tool', title: 'Read' } });
  assert.equal(delivered.length, 3, 'both pending chunk streams flush before non-chunk event');
  assert.deepEqual(delivered[0].event, { runId: 'r1', threadId: 't1', type: 'chunk', chunk: 'Hello ' });
  assert.deepEqual(delivered[1].event, { runId: 'r1', threadId: 't1', type: 'subagent-chunk', subagentId: 's1', providerId: 'codex', chunk: 'sub-1' });
  assert.equal(delivered[2].event.type, 'activity');

  // Timer flush delivers coalesced chunks without requiring a barrier.
  batcher.push(targetA, { runId: 'r1', threadId: 't1', type: 'chunk', chunk: 'world' });
  batcher.push(targetA, { runId: 'r1', threadId: 't1', type: 'chunk', chunk: '!' });
  await sleep(45);
  assert.equal(delivered.length, 4);
  assert.equal(delivered[3].event.chunk, 'world!');

  // Max buffered chars triggers immediate flush.
  batcher.push(targetA, { runId: 'r1', threadId: 't1', type: 'chunk', chunk: '0123456789' });
  batcher.push(targetA, { runId: 'r1', threadId: 't1', type: 'chunk', chunk: 'abcdef' });
  assert.equal(delivered.length, 5);
  assert.equal(delivered[4].event.chunk, '0123456789abcdef');

  // Switching target flushes the previous target's buffer first.
  batcher.push(targetA, { runId: 'r1', threadId: 't1', type: 'chunk', chunk: 'fromA' });
  batcher.push(targetB, { runId: 'r1', threadId: 't1', type: 'chunk', chunk: 'fromB' });
  assert.equal(delivered.length, 6);
  assert.equal(delivered[5].target, targetA);
  assert.equal(delivered[5].event.chunk, 'fromA');

  // `done` flushes remaining chunks before terminal event.
  batcher.push(targetB, { runId: 'r1', threadId: 't1', type: 'done', exitCode: 0 });
  assert.equal(delivered.length, 8);
  assert.equal(delivered[6].target, targetB);
  assert.equal(delivered[6].event.chunk, 'fromB');
  assert.equal(delivered[7].event.type, 'done');
  assert.equal(batcher.pendingCount(), 0);
}

// 2. git-utils: size caps, binary skipping, single-pass line counts, and
// summarizeChangedFilesWithSnapshot snapshot reuse.
{
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-git-utils-perf-'));
  try {
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });

    const names = ['café.ts', 'space -> copy.ts', 'a\tb.ts', 'multiline\nfile.ts'];
    assert.deepEqual(parseGitStatusOutput('R  café.ts\0old.ts\0?? space -> copy.ts\0', repoDir).map(e => e.relativePath), names.slice(0,2));
    for (const name of names) await fs.writeFile(path.join(repoDir, name), 'initial\n');
    assert.deepEqual((await readGitStatusEntries(repoDir)).map(e => e.relativePath).sort(), [...names].sort());
    execFileSync('git', ['add', '-A'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'names'], { cwd: repoDir });
    for (const name of names) await fs.appendFile(path.join(repoDir, name), 'more\n');
    const stats = await readNumstatMap(repoDir);
    for (const name of names) assert.equal(stats.get(name)?.additions, 1);
    execFileSync('git', ['add', '-A'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'updated names'], { cwd: repoDir });
    const baseFile = path.join(repoDir, 'base.txt');
    await fs.writeFile(baseFile, 'line1\nline2\n', 'utf8');
    execFileSync('git', ['add', 'base.txt'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const before = await captureGitChangeSnapshot(repoDir);
    assert.ok(before, 'before snapshot captured');

    // Add a small text file, a binary file with NUL bytes, a .png file, and a file over custom maxHashBytes.
    const textPath = path.join(repoDir, 'added.txt');
    const nulBinPath = path.join(repoDir, 'blob.txt');
    const pngPath = path.join(repoDir, 'image.png');
    const largePath = path.join(repoDir, 'large.txt');
    await fs.writeFile(textPath, 'one\ntwo\nthree\n', 'utf8');
    await fs.writeFile(nulBinPath, Buffer.from([0x61, 0x00, 0x62, 0x0a]));
    await fs.writeFile(pngPath, 'not-even-real-png-but-known-binary-ext\n', 'utf8');
    await fs.writeFile(largePath, 'x'.repeat(2048), 'utf8');

    const smallSig = await getFileSignature(textPath, { maxHashBytes: 1024 });
    const nulSig = await getFileSignature(nulBinPath, { maxHashBytes: 1024 });
    const pngSig = await getFileSignature(pngPath, { maxHashBytes: 1024 });
    const largeSig = await getFileSignature(largePath, { maxHashBytes: 1024 });

    assert.match(smallSig, /^file:\d+:[0-9a-f]{40}$/, 'small text file uses SHA-1 content signature');
    assert.match(nulSig, /^stat:\d+:/, 'NUL-byte binary file falls back to stat signature');
    assert.match(pngSig, /^stat:\d+:/, 'known binary extension falls back to stat signature');
    assert.match(largeSig, /^stat:2048:/, 'large file over cap falls back to stat signature');

    assert.equal(await getLineCount(textPath, { maxHashBytes: 1024 }), 3);
    assert.equal(await getLineCount(nulBinPath, { maxHashBytes: 1024 }), 0);
    assert.equal(await getLineCount(pngPath, { maxHashBytes: 1024 }), 0);
    assert.equal(await getLineCount(largePath, { maxHashBytes: 1024 }), 0);

    const { summaries, afterSnapshot } = await summarizeChangedFilesWithSnapshot(repoDir, before, {
      maxHashBytes: 1024,
    });
    assert.ok(afterSnapshot, 'returns reusable afterSnapshot');
    assert.equal(afterSnapshot.signatures.get('added.txt'), smallSig);
    assert.equal(afterSnapshot.signatures.get('large.txt'), largeSig);

    const byPath = new Map(summaries.map((item) => [item.path, item]));
    assert.equal(byPath.get('added.txt')?.additions, 3, 'untracked text file counted in single pass');
    assert.equal(byPath.get('large.txt')?.additions, 0, 'large file skips line counting');
    assert.equal(byPath.get('blob.txt')?.additions, 0, 'binary file skips line counting');

    // Reusing afterSnapshot for the next turn with no new changes reports empty summaries.
    const nextTurn = await summarizeChangedFilesWithSnapshot(repoDir, afterSnapshot, {
      maxHashBytes: 1024,
    });
    assert.deepEqual(nextTurn.summaries, []);

    // Recent snapshot cache records afterSnapshot across all drivers and Promise beforeSnapshot is awaited cleanly.
    const cachedSnap = getRecentGitSnapshot(repoDir);
    assert.ok(cachedSnap, 'records recent afterSnapshot for directory');
    assert.equal(cachedSnap.gitRoot, afterSnapshot.gitRoot);
    const settledBefore = await captureGitChangeSnapshot(repoDir, { maxHashBytes: 1024 });
    await fs.writeFile(path.join(repoDir, 'promise-after.txt'), 'world\n', 'utf8');
    const promiseSummary = await summarizeChangedFilesWithSnapshot(
      repoDir,
      Promise.resolve(settledBefore),
      { maxHashBytes: 1024 }
    );
    assert.ok(
      promiseSummary.summaries.some((item) => item.path === 'promise-after.txt'),
      'summarizeChangedFilesWithSnapshot awaits Promise beforeSnapshot cleanly'
    );
    clearRecentGitSnapshots();
    assert.equal(getRecentGitSnapshot(repoDir), null);
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
}

// 3. redactSecrets caching & no-match identity fast path.
{
  const ref = saveSecretRef('super-secret-token-1234', 'thread-redact-cache');
  assert.ok(ref.startsWith('dsr_'));

  const cleanPayload = {
    runId: 'r1',
    type: 'chunk',
    chunk: 'ordinary text without secrets',
    nested: { items: ['a', 'b', { ok: true }] },
  };
  const firstPass = redactSecrets(cleanPayload);
  assert.strictEqual(firstPass, cleanPayload, 'no-match fast path returns identical object reference');
  assert.strictEqual(firstPass.nested, cleanPayload.nested);
  assert.strictEqual(firstPass.nested.items, cleanPayload.nested.items);

  const dirtyPayload = {
    type: 'chunk',
    chunk: 'leaked super-secret-token-1234 here',
    nested: { unchanged: 'value' },
  };
  const redacted = redactSecrets(dirtyPayload);
  assert.notStrictEqual(redacted, dirtyPayload);
  assert.equal(redacted.chunk, 'leaked [secret] here');
  assert.strictEqual(redacted.nested, dirtyPayload.nested, 'unchanged sibling subtree keeps identity');

  // Adding another secret invalidates the cached forms immediately.
  saveSecretRef('second-secret-value-9999', 'thread-redact-cache');
  const redactedSecond = redactSecrets({ text: 'hit second-secret-value-9999' });
  assert.equal(redactedSecond.text, 'hit [secret]');

  // Expiring secrets via sweepExpiredSecretFiles invalidates the cache.
  await sweepExpiredSecretFiles(Date.now() + 48 * 60 * 60_000);
  const afterExpiry = { text: 'super-secret-token-1234' };
  assert.strictEqual(redactSecrets(afterExpiry), afterExpiry, 'expired secrets no longer cached');
}

// 4. provider-sign-in-watch: ignores unrelated events in watched ancestor dirs.
{
  const watchRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-signin-filter-'));
  try {
    let emittedHandler = null;
    let checkReads = 0;
    const targetFile = path.join(watchRoot, '.codex', 'auth.json');
    const watch = createProviderSignInWatch({
      files: () => {
        checkReads += 1;
        return { codex: [targetFile] };
      },
      onChange: () => {},
      minIntervalMs: 0,
      debounceMs: 10,
      watchFactory: (_dir, _opts, handler) => {
        emittedHandler = handler;
        return { close() {}, on() {} };
      },
    });

    await watch.check();
    await watch.start();
    assert.ok(emittedHandler, 'attached watcher on ancestor directory');
    const readsBefore = checkReads;

    // Unrelated file change in ancestor dir (like `~`) must be ignored.
    emittedHandler('rename', 'Desktop');
    emittedHandler('change', '.zsh_history');
    await sleep(40);
    assert.equal(checkReads, readsBefore, 'unrelated ancestor events do not trigger syncWatchers/check');

    // Expected child directory name `.codex` DOES trigger syncWatchers/check.
    emittedHandler('rename', '.codex');
    await sleep(40);
    assert.ok(checkReads > readsBefore, 'expected child directory event triggers check');
    watch.close();
  } finally {
    await fs.rm(watchRoot, { recursive: true, force: true });
  }
}

// 5. durango-deploy-watcher: checks durango.toml before spawning git worktree list,
// and suppresses redundant onStateChange broadcasts on idle polls.
{
  const gitCalls = [];
  const res = await inspectDeployProject('/fake/no-toml', {
    git: async (_cwd, args) => {
      gitCalls.push(args.join(' '));
      if (args[0] === 'rev-parse') return '/fake/no-toml';
      return '';
    },
    readFile: async () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  });
  assert.equal(res, null);
  assert.deepEqual(gitCalls, ['rev-parse --show-toplevel'], 'must not spawn git worktree list when durango.toml is absent');

  const states = [];
  let fetches = 0;
  let nowValue = 1_000_000;
  const watcher = createDeployWatcher({
    fetchDeploys: async () => {
      fetches += 1;
      return { targets: [{ target: 'web', pending: false, running: false }] };
    },
    inspectProject: async (p) => ({
      repoId: 'r1',
      checkout: p,
      deployTargets: new Set(['web']),
      verifyTargets: new Set(),
    }),
    isRunnerAlive: async () => false,
    startRunner: async () => ({ ok: true }),
    isSignedIn: async () => true,
    isOnline: () => true,
    onStateChange: (state) => states.push(state),
    sleep: (_ms, signal) =>
      new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        nowValue += 45_000;
        const t = setTimeout(resolve, 1);
        signal?.addEventListener('abort', () => {
          clearTimeout(t);
          resolve();
        }, { once: true });
      }),
    now: () => nowValue,
    log: () => {},
  });
  watcher.accountChanged(true);
  watcher.configure({ settings: { enabled: true }, projects: [{ id: 'p1', name: 'app', path: '/src/app' }] });
  const deadline = Date.now() + 2000;
  while (fetches < 4 && Date.now() < deadline) await sleep(5);
  watcher.stop();
  await watcher.idle();
  const watchingStates = states.filter((s) => s.status === 'watching');
  assert.equal(watchingStates.length, 1, 'steady-state idle polls must not broadcast duplicate watching states');
}

// 6. usage-stats: idle eviction frees in-memory map and reloads cleanly from disk cache.
{
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-usage-evict-'));
  try {
    const claudeRoot = path.join(tmp, 'claude');
    await fs.mkdir(path.join(claudeRoot, 'proj'), { recursive: true });
    const sessionFile = path.join(claudeRoot, 'proj', 'sess-1.jsonl');
    await fs.writeFile(
      sessionFile,
      `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-10-01T10:00:00.000Z',
        uuid: 'u1',
        requestId: 'req1',
        message: {
          id: 'm1',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 100, output_tokens: 50 },
        },
      })}\n`,
      'utf8'
    );
    const cacheFile = path.join(tmp, 'usage-cache.json');
    const store = createUsageStore({
      cacheFile,
      roots: { claude: claudeRoot, codex: [], antigravity: null, grok: path.join(tmp, 'grok') },
      idleEvictMs: 30,
    });
    await store.scan({ force: true });
    assert.equal(store.isLoaded(), true);
    assert.equal(store.entries().size, 1);

    await sleep(70);
    assert.equal(store.isLoaded(), false, 'idle timer evicts in-memory cache');
    assert.equal(store.entries().size, 0, 'evicted entries map is empty');

    await store.scan({ force: true });
    assert.equal(store.isLoaded(), true, 'subsequent scan reloads from usage-cache.json');
    assert.equal(store.entries().size, 1);
    assert.equal(store.stats().cacheHits, 1, 'reloaded entry hits cache without reparsing');
    store.evict();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

// 7. desktop-performance: zero-overhead when disabled; tracks boot milestones,
// IPC handle/on latency + stalls, and ChildProcess spawn basenames without
// leaking file paths or CLI arguments when enabled.
{
  const disabledHandlers = new Map();
  const disabledIpc = {
    handle(channel, fn) { disabledHandlers.set(channel, fn); },
    on(channel, fn) { disabledHandlers.set(`on:${channel}`, fn); },
  };
  const origHandle = disabledIpc.handle;
  const origOn = disabledIpc.on;
  const disabledMonitor = createDesktopPerfMonitor({ enabled: false });
  disabledMonitor.instrumentIpcMain(disabledIpc);
  assert.strictEqual(disabledIpc.handle, origHandle, 'disabled monitor must not wrap ipcMain.handle');
  assert.strictEqual(disabledIpc.on, origOn, 'disabled monitor must not wrap ipcMain.on');

  let clock = 100;
  const fakeHandlers = new Map();
  const fakeIpc = new EventEmitter();
  fakeIpc.handle = (channel, fn) => { fakeHandlers.set(channel, fn); };
  class FakeChildProcess extends EventEmitter {
    spawn() {
      return 0;
    }
  }
  const fakeCp = { ChildProcess: FakeChildProcess };

  const monitor = createDesktopPerfMonitor({
    enabled: true,
    stallThresholdMs: 50,
    now: () => clock,
  });
  monitor.instrumentIpcMain(fakeIpc);
  monitor.instrumentChildProcess(fakeCp);
  monitor.markBoot('main-eval');
  clock += 42;
  monitor.markBoot('app-ready');

  fakeIpc.handle('storage:load', async () => {
    clock += 12;
    return { ok: true };
  });
  fakeIpc.handle('git:getState', async () => {
    clock += 75;
    return { ok: true };
  });
  fakeIpc.handle('broken:channel', async () => {
    clock += 5;
    throw new Error('boom');
  });
  let onCalls = 0;
  const onListener = () => {
    onCalls += 1;
    clock += 2;
  };
  fakeIpc.on('terminal:input', onListener);

  await fakeHandlers.get('storage:load')({});
  await fakeHandlers.get('git:getState')({});
  await assert.rejects(() => fakeHandlers.get('broken:channel')({}), /boom/);
  fakeIpc.emit('terminal:input', {});
  assert.equal(onCalls, 1);
  // off() must detach the wrapped listener cleanly.
  fakeIpc.off('terminal:input', onListener);
  fakeIpc.emit('terminal:input', {});
  assert.equal(onCalls, 1, 'ipcMain.off detaches wrapped listener');

  const proc = new FakeChildProcess();
  proc.spawn({ file: '/usr/local/bin/git', args: ['git', 'status', '/secret/user/path'] });
  clock += 65;
  proc.emit('exit', 0);

  // errorMonitor must NOT swallow unhandled error events on ChildProcess.
  const errProc = new FakeChildProcess();
  errProc.spawn({ file: '/usr/local/bin/missing-bin', args: [] });
  assert.throws(() => errProc.emit('error', new Error('ENOENT')), /ENOENT/, 'unhandled child error still throws');

  const snap = monitor.snapshot({ topN: 5 });
  assert.equal(snap.boot['main-eval'], 100);
  assert.equal(snap.boot['app-ready'], 142);
  assert.equal(typeof snap.memory.heapUsedMiB, 'number');
  assert.equal(typeof snap.memory.externalMiB, 'number');
  assert.equal(snap.ipc.totalCalls, 4);
  assert.equal(snap.ipc.topByTotalMs[0].name, 'git:getState');
  assert.equal(snap.ipc.topByTotalMs[0].maxMs, 75);
  const broken = snap.ipc.topByTotalMs.find((item) => item.name === 'broken:channel');
  assert.equal(broken?.errors, 1);

  assert.equal(snap.spawns.totalSpawns, 2);
  const gitSpawn = snap.spawns.topByCount.find((item) => item.name === 'git');
  assert.equal(gitSpawn?.maxMs, 65, 'spawn tracker records command basename only');
  assert.ok(!JSON.stringify(snap).includes('/secret/user/path'), 'snapshot must never contain paths or args');

  assert.equal(snap.stalls.count, 1, 'tracks IPC stalls >= 50ms without counting async child lifetimes as stalls');
  monitor.resetIntervalCounters();
  const afterReset = monitor.snapshot();
  assert.equal(afterReset.ipc.totalCalls, 0);
  assert.equal(afterReset.spawns.totalSpawns, 0);
  assert.equal(afterReset.stalls.count, 0);

  monitor.dispose();
  assert.equal(FakeChildProcess.prototype.spawn.name, 'spawn', 'dispose restores original ChildProcess.prototype.spawn');
}

// 8. compile-cache: resolves packaged, dev, custom ORION_DEV_USER_DATA, and opt-out paths cleanly.
{
  const liveDir = '/Users/me/Library/Application Support/Orion';
  assert.equal(
    resolveCompileCacheDir({ isPackaged: true, userData: liveDir, env: {} }),
    path.join(liveDir, 'v8-compile-cache'),
  );
  assert.equal(
    resolveCompileCacheDir({ isPackaged: false, userData: liveDir, env: {} }),
    path.join('/Users/me/Library/Application Support/Orion (dev)', 'v8-compile-cache'),
  );
  assert.equal(
    resolveCompileCacheDir({ isPackaged: false, userData: liveDir, env: { ORION_DEV_USER_DATA: '/tmp/custom-dev' } }),
    path.join(path.resolve('/tmp/custom-dev'), 'v8-compile-cache'),
  );
  assert.equal(
    resolveCompileCacheDir({ isPackaged: true, userData: liveDir, env: { ORION_DISABLE_COMPILE_CACHE: '1' } }),
    null,
  );
  const calls = [];
  enableMainCompileCache({
    isPackaged: true,
    userData: liveDir,
    env: {},
    enableCompileCache: (dir) => {
      calls.push(dir);
      return { status: 1 };
    },
  });
  assert.deepEqual(calls, [path.join(liveDir, 'v8-compile-cache')]);
}

console.log('test-main-perf: ok');
