import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  createClaudeProcessSpawner,
  spawnSupervisedClaudeProcess,
} from '../src/main/claude-process.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  if (!pid || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitUntil = async (predicate, label) => {
  const deadline = Date.now() + 8000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, label);
    await delay(25);
  }
};

const onceEvent = (proc, event) =>
  new Promise((resolve) => {
    proc.once(event, (...args) => resolve(args));
  });

const TEST_FORCE_KILL_DELAY_MS = 120;

// 1. Clean exit: preserves protocol stdio, strips ELECTRON_RUN_AS_NODE,
// delivers full stderr before exit, and exposes exitCode/signalCode.
{
  const stderrChunks = [];
  const spawner = createClaudeProcessSpawner({
    stderr: (chunk) => stderrChunks.push(chunk),
    forceKillDelayMs: TEST_FORCE_KILL_DELAY_MS,
  });
  const script = `
    process.stdout.write(JSON.stringify({
      electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
      marker: process.env.TEST_MARKER ?? null,
    }) + '\\n');
    process.stderr.write('diagnostic-line-1\\n');
    process.stdin.on('data', (chunk) => {
      if (String(chunk).includes('bye')) {
        process.stderr.write('diagnostic-line-2\\n');
        process.exit(0);
      }
    });
  `;
  const proc = spawner({
    command: process.execPath,
    args: ['-e', script],
    env: { ...process.env, TEST_MARKER: 'ok', ELECTRON_RUN_AS_NODE: '1' },
  });
  const exited = onceEvent(proc, 'exit');
  let stdout = '';
  const gotInfo = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Clean fixture did not start')), 5000);
    proc.stdout.on('data', (chunk) => {
      stdout += String(chunk);
      const line = stdout.split('\n').find((entry) => entry.startsWith('{'));
      if (!line) return;
      clearTimeout(timer);
      resolve(JSON.parse(line));
    });
  });
  const info = await gotInfo;
  assert.equal(info.electronRunAsNode, null);
  assert.equal(info.marker, 'ok');
  proc.stdin.write('bye\n');
  const [code, signal] = await exited;
  assert.equal(code, 0);
  assert.equal(signal, null);
  assert.equal(proc.exitCode, 0);
  assert.equal(proc.signalCode, null);
  const stderrText = stderrChunks.join('');
  assert.match(stderrText, /diagnostic-line-1/);
  assert.match(stderrText, /diagnostic-line-2/);
}

// 2. Spawn failure: surfaces ENOENT with error code to the SDK transport.
{
  const proc = spawnSupervisedClaudeProcess(
    {
      command: '/nonexistent-durango-claude-binary-path',
      args: [],
      env: process.env,
    },
    { forceKillDelayMs: TEST_FORCE_KILL_DELAY_MS }
  );
  const [error] = await onceEvent(proc, 'error');
  assert.equal(error.code, 'ENOENT');
  await onceEvent(proc, 'exit');
}

// Fixture mimicking Claude Code running a SIGTERM-resistant worker in its own
// process group AND a separate-session (detached) Bash/build grandchild tree.
const sleeperSource = `
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
`;
const claudeTreeSource = `
  const { spawn } = require('node:child_process');
  process.on('SIGTERM', () => {});
  const sameGroup = spawn(process.execPath, ['-e', ${JSON.stringify(sleeperSource)}], {
    stdio: 'ignore',
  });
  // Separate process group / session like Claude's Bash tool spawns.
  const detachedTool = spawn(process.execPath, ['-e', ${JSON.stringify(sleeperSource)}], {
    stdio: 'ignore',
    detached: process.platform !== 'win32',
  });
  console.log(JSON.stringify({
    claude: process.pid,
    sameGroup: sameGroup.pid,
    detachedTool: detachedTool.pid,
  }));
  setInterval(() => {}, 1000);
`;

const readPids = (stream) =>
  new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('Tree fixture did not start: ' + output)), 7000);
    stream.on('data', (chunk) => {
      output += String(chunk);
      for (const line of output.split('\n')) {
        if (!line.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.claude && parsed.sameGroup && parsed.detachedTool) {
            clearTimeout(timer);
            resolve(parsed);
          }
        } catch {}
      }
    });
  });

const cleanupPids = (pids) => {
  for (const pid of [pids?.claude, pids?.sameGroup, pids?.detachedTool]) {
    if (alive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }
};

// 3. Explicit kill and forwarded signal abort both reap Claude, its same-PGID
// child, and its separate-session detached tool descendant.
await Promise.all(
  ['kill', 'signal-abort'].map(async (mode) => {
    const controller = new AbortController();
    const proc = spawnSupervisedClaudeProcess(
      {
        command: process.execPath,
        args: ['-e', claudeTreeSource],
        env: process.env,
        signal: controller.signal,
      },
      { forceKillDelayMs: TEST_FORCE_KILL_DELAY_MS }
    );
    const exited = onceEvent(proc, 'exit');
    let pids;
    try {
      pids = await readPids(proc.stdout);
      assert.ok(alive(pids.claude) && alive(pids.sameGroup) && alive(pids.detachedTool));
      if (mode === 'kill') proc.kill('SIGTERM');
      else controller.abort();
      await exited;
      await waitUntil(
        () => !alive(pids.claude) && !alive(pids.sameGroup) && !alive(pids.detachedTool),
        `mode=${mode}: Claude and all descendants (including detached tool) must be reaped`
      );
    } finally {
      cleanupPids(pids);
    }
  })
);

// 4. Simulate Durango Code crashing / receiving SIGKILL without running any
// app teardown. Only IPC disconnect notifies the supervisor, which must reap
// Claude, its same-PGID child, and its detached separate-session tool child.
{
  const moduleUrl = new URL('../src/main/claude-process.js', import.meta.url).href;
  const owner = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        import { spawnSupervisedClaudeProcess } from ${JSON.stringify(moduleUrl)};
        const proc = spawnSupervisedClaudeProcess({
          command: process.execPath,
          args: ['-e', ${JSON.stringify(claudeTreeSource)}],
          env: process.env,
        }, { forceKillDelayMs: ${TEST_FORCE_KILL_DELAY_MS} });
        proc.stdout.pipe(process.stdout);
        console.log(JSON.stringify({ supervisor: proc.pid }));
      `,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    }
  );
  let supervisor;
  let pids;
  let ownerOut = '';
  let ownerErr = '';
  owner.stderr.on('data', (chunk) => {
    ownerErr += String(chunk);
  });
  let timer;
  const ready = new Promise((resolve) => {
    owner.stdout.on('data', (chunk) => {
      ownerOut += String(chunk);
      for (const line of ownerOut.split('\n')) {
        try {
          const value = JSON.parse(line);
          if (value.supervisor) supervisor = value.supervisor;
          if (value.claude && value.sameGroup && value.detachedTool) resolve(value);
        } catch {}
      }
    });
  });
  try {
    pids = await Promise.race([
      ready,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Owner fixture did not start: ' + ownerOut + ownerErr)),
          7000
        );
      }),
    ]);
    clearTimeout(timer);
    assert.ok(supervisor, 'supervisor pid must be captured');
    assert.ok(alive(pids.claude) && alive(pids.sameGroup) && alive(pids.detachedTool));
    if (process.platform === 'win32') owner.kill('SIGKILL');
    else process.kill(-owner.pid, 'SIGKILL');
    await waitUntil(
      () =>
        !alive(pids.claude) &&
        !alive(pids.sameGroup) &&
        !alive(pids.detachedTool) &&
        !alive(supervisor),
      'supervisor must reap Claude, its same-PGID child, and detached tool descendants after owner SIGKILL'
    );
  } finally {
    clearTimeout(timer);
    try {
      owner.kill('SIGKILL');
    } catch {}
    if (alive(supervisor)) {
      try {
        process.kill(supervisor, 'SIGTERM');
      } catch {}
    }
    cleanupPids(pids);
  }
}

console.log('Claude process supervision tests passed.');
