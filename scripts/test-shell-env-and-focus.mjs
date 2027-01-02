import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  commandPathCache,
  diffLoginShellEnv,
  disposeActiveProbeProcesses,
  execFileAsync,
  findExecutableInPath,
  findExecutableInPathSync,
  getActiveProbeCount,
  guardShellCommandForMise,
  invalidateSyncCommandPathCache,
  isMiseLazyWrapper,
  isMisePathDir,
  isProcessGroupAlive,
  launchPathInTerminal,
  parseShellEnvOutput,
  resolveCommandPath,
  resolveLoginShell,
  resyncShellPath,
  runShellCommand,
  sanitizePathForMiseWrappers,
  parseCommandPath,
  shellInvocationForCommand,
  shellPathProbeCommand,
  spawnSpecForArgv,
  startShellPathSync,
  SYNC_COMMAND_PATH_CACHE_MAX_SIZE,
  SYNC_COMMAND_PATH_CACHE_TTL_MS,
  syncCommandPathCache,
  waitForPendingProbeShutdowns,
  withLoginShellEnv,
  withLoopbackNoProxy,
} from '../src/main/shell-env.js';
import { killAgentChild } from '../src/main/run-registry.js';
import { createFocusCooldown, isSameGitState } from '../src/app/focusCooldown.ts';

// --- 1. Shell PATH probe command (POSIX + fish + other shells) ----------------

assert.match(
  shellPathProbeCommand('/opt/homebrew/bin/fish'),
  /string join : -- \$PATH/,
  'fish uses colon-joined PATH rather than space-separated "$PATH"'
);
assert.match(
  shellPathProbeCommand('/bin/zsh'),
  /"\$PATH"/,
  'zsh reads colon-separated $PATH'
);
assert.match(
  shellPathProbeCommand('/usr/local/bin/elvish'),
  /printenv PATH/,
  'unknown non-POSIX shells use printenv PATH for colon-separated PATH'
);

// --- 2. Direct PATH resolution (POSIX + Windows) ------------------------------

const fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'orion-shell-env-test-'));
try {
  const dirA = path.join(fixtureDir, 'bin-a');
  const dirB = path.join(fixtureDir, 'bin-b');
  const dirSpace = path.join(fixtureDir, 'Program Files', 'My CLI');
  const targetDir = path.join(fixtureDir, 'targets');
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });
  await mkdir(dirSpace, { recursive: true });
  await mkdir(targetDir, { recursive: true });

  // A directory named `mycli` in dirA must be skipped even though directories have +x.
  await mkdir(path.join(dirA, 'mycli'));
  // A non-executable file named `mycli` in a middle dir must be skipped on POSIX.
  const dirNonExec = path.join(fixtureDir, 'bin-nonexec');
  await mkdir(dirNonExec, { recursive: true });
  await writeFile(path.join(dirNonExec, 'mycli'), '#!/bin/sh\n', 'utf8');
  await chmod(path.join(dirNonExec, 'mycli'), 0o644);
  // Real executable in dirB.
  const realCli = path.join(dirB, 'mycli');
  await writeFile(realCli, '#!/bin/sh\n', 'utf8');
  await chmod(realCli, 0o755);

  const testPath = [dirA, dirNonExec, dirB].join(':');
  assert.equal(
    await findExecutableInPath('mycli', { PATH: testPath }, 'linux'),
    realCli,
    'skips directories and non-executable files and resolves first executable in PATH order'
  );

  // Precedence: executable in dirA wins over dirB.
  const firstWinner = path.join(dirA, 'winner');
  const secondWinner = path.join(dirB, 'winner');
  await writeFile(firstWinner, '#!/bin/sh\n', 'utf8');
  await writeFile(secondWinner, '#!/bin/sh\n', 'utf8');
  await chmod(firstWinner, 0o755);
  await chmod(secondWinner, 0o755);
  assert.equal(
    await findExecutableInPath('winner', { PATH: `${dirA}:${dirB}` }, 'linux'),
    firstWinner,
    'respects PATH precedence order'
  );

  // Symlink to executable works.
  const linkedTarget = path.join(targetDir, 'real-tool');
  const linkedCmd = path.join(dirA, 'linked-tool');
  await writeFile(linkedTarget, '#!/bin/sh\n', 'utf8');
  await chmod(linkedTarget, 0o755);
  await symlink(linkedTarget, linkedCmd);
  assert.equal(
    await findExecutableInPath('linked-tool', { PATH: dirA }, 'linux'),
    linkedCmd,
    'resolves symlinks pointing to executable files'
  );

  // Absolute paths (including paths with spaces!) resolve; relative/invalid names return null.
  const spacedCli = path.join(dirSpace, 'my tool');
  await writeFile(spacedCli, '#!/bin/sh\n', 'utf8');
  await chmod(spacedCli, 0o755);
  assert.equal(await findExecutableInPath(realCli, { PATH: '' }, 'linux'), realCli);
  assert.equal(
    await findExecutableInPath(spacedCli, { PATH: '' }, 'linux'),
    spacedCli,
    'absolute paths containing spaces must resolve'
  );
  assert.equal(await findExecutableInPath(path.join(dirA, 'mycli'), { PATH: '' }, 'linux'), null);
  assert.equal(await findExecutableInPath('./mycli', { PATH: dirB }, 'linux'), null);
  assert.equal(await findExecutableInPath('', { PATH: dirB }, 'linux'), null);
  assert.equal(await findExecutableInPath('my cli', { PATH: dirB }, 'linux'), null);
  assert.equal(await findExecutableInPath('nonexistent-cli-xyz', { PATH: testPath }, 'linux'), null);

  // --- Windows PATH resolution (runs unconditionally across all host OSes) ---
  const winFiles = new Set([
    'c:\\users\\alice\\appdata\\roaming\\npm\\claude', // extensionless POSIX shim
    'c:\\users\\alice\\appdata\\roaming\\npm\\claude.cmd',
    'c:\\users\\alice\\appdata\\roaming\\npm\\codex', // extensionless shim in earlier dir
    'c:\\tools\\codex.exe', // real binary in later dir
    'c:\\program files\\nodejs\\npm.cmd',
    'c:\\tools\\both.com',
    'c:\\tools\\both.exe',
  ]);
  const fakeWinExec = async (candidate) => winFiles.has(candidate.toLowerCase());
  const winEnv = {
    Path: '"C:\\Users\\Alice\\AppData\\Roaming\\npm";"C:\\Program Files\\nodejs";C:\\Tools',
    PathExt: '.COM;.EXE;.BAT;.CMD',
  };
  assert.equal(
    await findExecutableInPath('claude', winEnv, 'win32', fakeWinExec),
    'C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.cmd',
    'Windows skips extensionless npm shims and picks .cmd'
  );
  assert.equal(
    await findExecutableInPath('codex', winEnv, 'win32', fakeWinExec),
    'C:\\Tools\\codex.exe',
    'Windows extensionless shim in earlier PATH dir does not shadow .exe in later dir'
  );
  assert.equal(
    await findExecutableInPath('both', winEnv, 'win32', fakeWinExec),
    'C:\\Tools\\both.com',
    'Windows respects PATHEXT ordering (.COM before .EXE)'
  );
  assert.equal(
    await findExecutableInPath('npm', winEnv, 'win32', fakeWinExec),
    'C:\\Program Files\\nodejs\\npm.cmd',
    'Windows handles quoted PATH entries with spaces and mixed-case Path/PathExt'
  );
  assert.equal(
    await findExecutableInPath('C:\\Program Files\\nodejs\\npm.cmd', winEnv, 'win32', fakeWinExec),
    'C:\\Program Files\\nodejs\\npm.cmd',
    'Windows handles explicit absolute paths with spaces'
  );
  assert.equal(
    await findExecutableInPath('C:\\Program Files\\nodejs\\npm', winEnv, 'win32', fakeWinExec),
    'C:\\Program Files\\nodejs\\npm.cmd',
    'Windows appends PATHEXT to extensionless absolute paths'
  );
  assert.equal(
    await findExecutableInPath('C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex', winEnv, 'win32', fakeWinExec),
    null,
    'Windows does not treat extensionless absolute shims as runnable executables'
  );

  // Parity with `command -v` against the synced process.env.PATH (avoids macOS
  // `/etc/zprofile` path_helper reordering between `-ilc` and `-lc`).
  await startShellPathSync();
  for (const cmd of ['sh', 'git', 'node']) {
    commandPathCache.clear();
    const direct = await resolveCommandPath(cmd);
    const { stdout } = await execFileAsync('/bin/sh', ['-c', `command -v '${cmd}'`], {
      env: process.env,
      timeout: 4000,
    });
    const shellResolved = parseCommandPath(stdout);
    assert.equal(direct, shellResolved, `resolveCommandPath(${cmd}) matches command -v on synced PATH`);
  }

  // resyncShellPath() clears cached entries and prevents stale lookups from sticking.
  commandPathCache.set('resync-sentinel', { path: '/stale/path', expiresAt: Date.now() + 60_000 });
  await resyncShellPath();
  assert.equal(commandPathCache.has('resync-sentinel'), false, 'resyncShellPath clears commandPathCache');
} finally {
  await rm(fixtureDir, { recursive: true, force: true });
}

// --- 3. Focus cooldown (leading + trailing throttle) & git state equality -----

let fakeNow = 1000;
const scheduled = [];
const fakeTimers = {
  setTimer: (fn, ms) => {
    const entry = { id: scheduled.length + 1, fn, ms, runAt: fakeNow + ms, cancelled: false };
    scheduled.push(entry);
    return entry;
  },
  clearTimer: (entry) => {
    entry.cancelled = true;
  },
};
const flushTimersTo = (targetNow) => {
  fakeNow = targetNow;
  for (const entry of scheduled) {
    if (!entry.cancelled && entry.runAt <= fakeNow) {
      entry.cancelled = true;
      entry.fn();
    }
  }
};

const cooldown = createFocusCooldown(5000, () => fakeNow, fakeTimers);
assert.equal(cooldown.tryRun(), true, 'first run succeeds');
assert.equal(cooldown.tryRun(), false, 'immediate repeat is suppressed');
fakeNow += 4999;
assert.equal(cooldown.tryRun(), false, 'repeat just before cooldown expiry is suppressed');
fakeNow += 1;
assert.equal(cooldown.tryRun(), true, 'run at cooldown boundary succeeds');
fakeNow += 1000;
cooldown.mark();
fakeNow += 4000;
assert.equal(cooldown.tryRun(), false, 'mark() refreshes cooldown window');
cooldown.reset();
assert.equal(cooldown.tryRun(), true, 'reset() clears cooldown immediately');

// Leading + trailing throttle: quick terminal round-trip within cooldown is
// coalesced into ONE trailing run rather than dropped permanently.
let triggerCount = 0;
let busy = false;
const trailing = createFocusCooldown(5000, () => fakeNow, fakeTimers);
trailing.mark(10_000);
fakeNow = 12_000;
assert.equal(trailing.trigger(() => { triggerCount += 1; }, { isBusy: () => busy }), false);
fakeNow = 12_500;
assert.equal(trailing.trigger(() => { triggerCount += 1; }, { isBusy: () => busy }), false);
assert.equal(triggerCount, 0, 'rapid focus events inside cooldown do not run immediately');
flushTimersTo(15_000);
assert.equal(triggerCount, 1, 'coalesced trailing run fires once when cooldown expires');

// If busy when cooldown expires, trailing run defers until not busy.
busy = true;
fakeNow = 20_000;
assert.equal(trailing.trigger(() => { triggerCount += 1; }, { isBusy: () => busy }), false);
flushTimersTo(20_250);
assert.equal(triggerCount, 1, 'still deferred while busy');
busy = false;
flushTimersTo(20_500);
assert.equal(triggerCount, 2, 'runs once busy clears');

// Paired OS events (e.g. visibilitychange + focus within < 250 ms) do not
// schedule a duplicate trailing refresh when idle.
let dedupeCount = 0;
const paired = createFocusCooldown(5000, () => fakeNow, fakeTimers);
fakeNow = 40_000;
assert.equal(paired.trigger(() => { dedupeCount += 1; }), true, 'leading event fires immediately');
fakeNow = 40_010;
assert.equal(paired.trigger(() => { dedupeCount += 1; }), false, 'paired echo within 250ms is ignored');
flushTimersTo(46_000);
assert.equal(dedupeCount, 1, 'paired echo did not schedule a duplicate trailing refresh');

// A real human return after >= 250 ms (still inside 5s cooldown) DOES schedule a trailing refresh.
fakeNow = 46_000;
assert.equal(paired.trigger(() => { dedupeCount += 1; }), true);
fakeNow = 47_500;
assert.equal(paired.trigger(() => { dedupeCount += 1; }), false);
flushTimersTo(51_000);
assert.equal(dedupeCount, 3, 'return after dedupe window schedules one trailing refresh');

// Explicit mark() cancels any queued trailing retry; cancel() prevents firing.
fakeNow = 21_000;
trailing.trigger(() => { triggerCount += 1; });
trailing.mark(21_500);
flushTimersTo(26_000);
assert.equal(triggerCount, 2, 'explicit mark() cancels stale trailing timer');
fakeNow = 23_000;
assert.equal(trailing.trigger(() => { triggerCount += 1; }), false, 'inside cooldown queues trailing timer');
trailing.cancel();
flushTimersTo(35_000);
assert.equal(triggerCount, 2, 'cancel() prevents queued trailing timer from firing');

const gitA = {
  ok: true,
  isGitRepository: true,
  root: '/repo',
  originUrl: 'https://example.com/repo.git',
  sourceProvider: 'orion',
  githubMirrorUrl: null,
  currentBranch: 'main',
  detachedHead: null,
  branches: [
    { name: 'main', current: true, hasUpstream: true },
    { name: 'feat', current: false, hasUpstream: false },
  ],
  hasUncommittedChanges: false,
  ahead: 0,
  behind: 0,
};
const gitClone = structuredClone(gitA);
assert.equal(isSameGitState(gitA, gitClone), true, 'equal git states compare identical');
assert.equal(isSameGitState(gitA, { ...gitClone, ahead: 1 }), false, 'ahead change detected');
assert.equal(isSameGitState(gitA, { ...gitClone, hasUncommittedChanges: true }), false, 'dirty change detected');
assert.equal(isSameGitState(gitA, { ...gitClone, currentBranch: 'feat' }), false, 'branch change detected');
assert.equal(
  isSameGitState(gitA, { ...gitClone, branches: [{ name: 'main', current: true, hasUpstream: true }] }),
  false,
  'branch list change detected'
);
assert.equal(isSameGitState(null, gitA), false);
assert.equal(isSameGitState(null, null), true);

// --- 4. Cross-platform shell resolution, spawn helpers & Linux terminal probe -

assert.equal(
  resolveLoginShell({ platform: 'linux', env: {}, hasFile: (p) => p === '/bin/bash' || p === '/bin/sh' }),
  '/bin/bash',
  'Linux falls back to /bin/bash when SHELL is unset and /bin/zsh is absent'
);
assert.equal(
  resolveLoginShell({ platform: 'linux', env: {}, hasFile: (p) => p === '/bin/sh' }),
  '/bin/sh',
  'Linux falls back to /bin/sh when /bin/bash is absent'
);
assert.equal(
  resolveLoginShell({ platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } }),
  'C:\\Windows\\System32\\cmd.exe',
  'Windows resolves ComSpec'
);

const winExeSpec = spawnSpecForArgv(['C:\\Tools\\codex.exe', 'app-server', '--flag'], { platform: 'win32' });
assert.equal(winExeSpec.command, 'C:\\Tools\\codex.exe');
assert.deepEqual(winExeSpec.args, ['app-server', '--flag']);
assert.equal(winExeSpec.options.shell, false);

const winCmdSpec = spawnSpecForArgv(['codex', 'exec', 'hello & world'], {
  platform: 'win32',
  env: { ComSpec: 'cmd.exe' },
});
assert.equal(winCmdSpec.command, 'cmd.exe');
assert.equal(winCmdSpec.args[0], '/d');
assert.equal(winCmdSpec.args[1], '/s');
assert.equal(winCmdSpec.args[2], '/c');
assert.doesNotMatch(winCmdSpec.args[3], /^-lc|'/);
assert.equal(winCmdSpec.options.windowsVerbatimArguments, true);

const winShellCmd = shellInvocationForCommand('npm --version', { platform: 'win32', env: {} });
assert.equal(winShellCmd.command, 'cmd.exe');
assert.deepEqual(winShellCmd.args, ['/d', '/s', '/c', '"npm --version"']);

// Linux terminal probe picks first available terminal, attaches error handler, and unrefs.
{
  const spawned = [];
  let unrefCalled = false;
  let errorListenerCount = 0;
  const result = await launchPathInTerminal('/tmp/demo', {
    platform: 'linux',
    findExecutable: async (name) => (name === 'kitty' ? '/usr/bin/kitty' : null),
    spawnImpl: (cmd, args, opts) => {
      spawned.push({ cmd, args, opts });
      const fake = new EventEmitter();
      fake.unref = () => {
        unrefCalled = true;
      };
      const origOn = fake.on.bind(fake);
      fake.on = (ev, fn) => {
        if (ev === 'error') errorListenerCount += 1;
        return origOn(ev, fn);
      };
      return fake;
    },
    onSpawnError: () => {},
  });
  assert.equal(result.launched, 'kitty');
  assert.equal(spawned[0].cmd, '/usr/bin/kitty');
  assert.equal(spawned[0].opts.detached, true);
  assert.equal(unrefCalled, true);
  assert.ok(errorListenerCount >= 1, 'attaches error listener to prevent uncaught ENOENT crash');

  await assert.rejects(
    launchPathInTerminal('/tmp/demo', {
      platform: 'linux',
      findExecutable: async () => null,
    }),
    /No supported Linux terminal/
  );
}

// --- 5. killAgentChild spawn failure, error, ESRCH & bounded fallback --------

{
  // Spawn failure (ENOENT -> pid === undefined) settles immediately without hanging.
  const missingChild = spawn('/nonexistent-durango-binary-xyz', [], { stdio: 'ignore' });
  missingChild.on('error', () => {});
  assert.equal(missingChild.pid, undefined);
  await killAgentChild(missingChild);

  // Child that emits 'error' resolves killAgentChild promptly.
  const errChild = new EventEmitter();
  errChild.pid = 99999998;
  errChild.exitCode = null;
  errChild.signalCode = null;
  errChild.kill = () => {
    queueMicrotask(() => errChild.emit('error', new Error('boom')));
    return true;
  };
  await killAgentChild(errChild, 'thread-err', { forceDelayMs: 50, fallbackDelayMs: 50 });

  // Child whose kill throws ESRCH resolves immediately.
  const esrchChild = new EventEmitter();
  esrchChild.pid = 99999997;
  esrchChild.exitCode = null;
  esrchChild.signalCode = null;
  esrchChild.kill = () => {
    const err = new Error('ESRCH');
    err.code = 'ESRCH';
    throw err;
  };
  await killAgentChild(esrchChild, 'thread-esrch', { forceDelayMs: 5000, fallbackDelayMs: 5000 });

  // Stubborn child that ignores signals and never emits exit/close settles via fallback timeout.
  const stubbornChild = new EventEmitter();
  stubbornChild.pid = 99999996;
  stubbornChild.exitCode = null;
  stubbornChild.signalCode = null;
  const signals = [];
  stubbornChild.kill = (sig) => {
    signals.push(sig);
    return true;
  };
  await killAgentChild(stubbornChild, 'thread-stubborn', { forceDelayMs: 25, fallbackDelayMs: 25 });
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);

  // Real detached POSIX child exits cleanly via process-group signal.
  if (process.platform !== 'win32') {
    const sleepy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      detached: true,
      stdio: 'ignore',
    });
    await killAgentChild(sleepy, 'thread-real');
    assert.ok(sleepy.exitCode !== null || sleepy.signalCode !== null);
  }
}

// --- 6. Process-group timeout, AbortSignal & app shutdown cleanup -------------

assert.equal(isProcessGroupAlive(12345, 'win32'), false, 'win32 never probes negative PIDs');

if (process.platform !== 'win32') {
  const probeTmpDir = await mkdtemp(path.join(os.tmpdir(), 'orion-probe-cleanup-test-'));
  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code !== 'ESRCH';
    }
  };
  const waitForPidFile = async (filePath, maxMs = 4000) => {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      try {
        const text = (await readFile(filePath, 'utf8')).trim();
        const pid = Number(text);
        if (Number.isInteger(pid) && pid > 0) return pid;
      } catch {}
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for pid file ${filePath}`);
  };

  try {
    // Stubborn grandchild traps SIGTERM and stays alive in the same process group.
    const stubbornGrandchildScript = (pidFile) =>
      `node -e 'process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);' & wait`;

    // 6a. Timeout kills entire process group (SIGTERM -> SIGKILL escalation), zero orphans.
    {
      const pidFile = path.join(probeTmpDir, 'timeout-grandchild.pid');
      let timeoutError = null;
      try {
        await execFileAsync('/bin/bash', ['-c', stubbornGrandchildScript(pidFile)], {
          timeout: 350,
          forceKillDelayMs: 120,
          fallbackDelayMs: 500,
        });
      } catch (error) {
        timeoutError = error;
      }
      assert.ok(timeoutError, 'timed-out probe rejects');
      assert.equal(timeoutError.killed, true, 'timeout error sets killed=true');
      assert.equal(timeoutError.timedOut, true, 'timeout error sets timedOut=true');
      const grandchildPid = await waitForPidFile(pidFile, 500);
      assert.equal(
        isPidAlive(grandchildPid),
        false,
        `stubborn grandchild (pid ${grandchildPid}) must be reaped via process-group SIGKILL`
      );
      assert.equal(getActiveProbeCount(), 0, 'active probe registry drains after timeout');
    }

    // 6b. AbortSignal kills entire process group cleanly.
    {
      const pidFile = path.join(probeTmpDir, 'abort-grandchild.pid');
      const controller = new AbortController();
      const pending = execFileAsync('/bin/bash', ['-c', stubbornGrandchildScript(pidFile)], {
        signal: controller.signal,
        timeout: 15000,
        forceKillDelayMs: 120,
        fallbackDelayMs: 500,
      });
      const grandchildPid = await waitForPidFile(pidFile);
      assert.equal(isPidAlive(grandchildPid), true, 'grandchild is alive before abort');
      controller.abort();
      let abortError = null;
      try {
        await pending;
      } catch (error) {
        abortError = error;
      }
      assert.ok(abortError, 'aborted probe rejects');
      assert.equal(abortError.name, 'AbortError');
      assert.equal(abortError.code, 'ABORT_ERR');
      assert.equal(abortError.killed, true);
      assert.equal(isPidAlive(grandchildPid), false, 'aborted grandchild is dead');
      assert.equal(getActiveProbeCount(), 0, 'active probe registry drains after abort');
    }

    // 6c. Shutdown cleanup (`disposeActiveProbeProcesses`) kills all active probe trees.
    {
      const pidFileA = path.join(probeTmpDir, 'shutdown-a.pid');
      const pidFileB = path.join(probeTmpDir, 'shutdown-b.pid');
      const probeA = execFileAsync('/bin/bash', ['-c', stubbornGrandchildScript(pidFileA)], {
        timeout: 30000,
        forceKillDelayMs: 120,
        fallbackDelayMs: 500,
      });
      const probeB = runShellCommand(
        stubbornGrandchildScript(pidFileB),
        30000,
        {},
        { shell: '/bin/bash', forceKillDelayMs: 120, fallbackDelayMs: 500 }
      );
      const settledProbes = Promise.allSettled([probeA, probeB]);
      const [pidA, pidB] = await Promise.all([waitForPidFile(pidFileA), waitForPidFile(pidFileB)]);
      assert.ok(getActiveProbeCount() >= 2, 'both in-flight probes are tracked');
      await disposeActiveProbeProcesses({ forceKillDelayMs: 120 });
      await waitForPendingProbeShutdowns();
      const [resA, resB] = await settledProbes;
      assert.equal(resA.status, 'rejected', 'probe A rejected on shutdown');
      assert.equal(resB.status, 'rejected', 'probe B rejected on shutdown');
      assert.equal(isPidAlive(pidA), false, 'shutdown reaped probe A grandchild');
      assert.equal(isPidAlive(pidB), false, 'shutdown reaped probe B grandchild');
      assert.equal(getActiveProbeCount(), 0, 'active probe registry is empty after shutdown');
    }
  } finally {
    await rm(probeTmpDir, { recursive: true, force: true });
  }
}

// --- 7. Recursive `mise` lazy-install wrapper detection & safe execution ------

assert.equal(isMisePathDir('/home/u/.local/share/mise/shims'), true);
assert.equal(isMisePathDir('/home/u/.local/share/mise/installs/opencode/1.0/bin'), true);
assert.equal(isMisePathDir('/home/u/.local/bin'), false);

{
  const fakeHome = '/home/testuser';
  const localBin = `${fakeHome}/.local/bin`;
  const miseInstall = `${fakeHome}/.local/share/mise/installs/opencode/latest`;
  const miseShims = `${fakeHome}/.local/share/mise/shims`;
  const reordered = sanitizePathForMiseWrappers(
    `${localBin}:/custom/bin:${miseInstall}:${miseShims}:/usr/bin`,
    { homeDir: fakeHome, platform: 'linux' }
  );
  assert.equal(
    reordered,
    `/custom/bin:${miseInstall}:${miseShims}:${localBin}:/usr/bin`,
    'moves ~/.local/bin immediately after mise installs/shims'
  );
  const alreadySafe = `/custom/bin:${miseInstall}:${miseShims}:/usr/bin:${localBin}`;
  assert.equal(
    sanitizePathForMiseWrappers(alreadySafe, { homeDir: fakeHome, platform: 'linux' }),
    alreadySafe,
    'leaves already-safe PATH ordering untouched'
  );
  assert.equal(
    sanitizePathForMiseWrappers(`${localBin}:${miseShims}`, { homeDir: fakeHome, platform: 'win32' }),
    `${localBin}:${miseShims}`,
    'no-op on win32'
  );
  assert.match(
    guardShellCommandForMise('opencode --version', { shell: '/bin/bash', platform: 'linux' }),
    /\$HOME\/\.local\/bin.*opencode --version/,
    'wraps POSIX shell command with inline PATH guard'
  );
  assert.equal(
    guardShellCommandForMise('opencode --version', { shell: '/usr/bin/fish', platform: 'linux' }),
    'opencode --version',
    'does not inject POSIX sh syntax into fish'
  );
}

if (process.platform !== 'win32') {
  const miseFixtureDir = await mkdtemp(path.join(os.tmpdir(), 'orion-mise-wrapper-test-'));
  try {
    const fakeHome = path.join(miseFixtureDir, 'home');
    const localBin = path.join(fakeHome, '.local', 'bin');
    const miseInstallsRoot = path.join(fakeHome, '.local', 'share', 'mise', 'installs');
    const mytoolInstallBin = path.join(miseInstallsRoot, 'mytool', '1.0', 'bin');
    const coldtoolInstallBin = path.join(miseInstallsRoot, 'coldtool', '1.0', 'bin');
    const miseShims = path.join(fakeHome, '.local', 'share', 'mise', 'shims');
    const fakeSysBin = path.join(miseFixtureDir, 'sys-bin');

    await mkdir(localBin, { recursive: true });
    await mkdir(mytoolInstallBin, { recursive: true });
    await mkdir(miseShims, { recursive: true });
    await mkdir(fakeSysBin, { recursive: true });

    // Real binary already installed in mise.
    const realMytool = path.join(mytoolInstallBin, 'mytool');
    await writeFile(realMytool, '#!/bin/sh\necho "real-mise-binary"\n', 'utf8');
    await chmod(realMytool, 0o755);

    // Omarchy-style mise lazy-install wrappers in ~/.local/bin (with depth guard in test only
    // via env var inside fake mise so a broken guard fails loudly instead of spinning).
    const mytoolWrapper = path.join(localBin, 'mytool');
    await writeFile(
      mytoolWrapper,
      '#!/bin/bash\nexport MISE_MINIMUM_RELEASE_AGE=0\nmise use -g --quiet "mytool" || exit 1\nexec mise x "mytool" -- "mytool" "$@"\n',
      'utf8'
    );
    await chmod(mytoolWrapper, 0o755);

    const coldtoolWrapper = path.join(localBin, 'coldtool');
    await writeFile(
      coldtoolWrapper,
      '#!/bin/bash\nexport MISE_MINIMUM_RELEASE_AGE=0\nmise use -g --quiet "coldtool" || exit 1\nexec mise x "coldtool" -- "coldtool" "$@"\n',
      'utf8'
    );
    await chmod(coldtoolWrapper, 0o755);

    // A normal non-wrapper executable in ~/.local/bin must keep normal PATH precedence.
    const nativeBin = path.join(localBin, 'nativebin');
    await writeFile(nativeBin, '#!/bin/sh\necho "native-local-bin"\n', 'utf8');
    await chmod(nativeBin, 0o755);

    // Fake `mise` reproducing mise x's real behavior: inserts the tool's install dir
    // at the existing mise/shims slot in PATH (leaving anything ahead of mise/shims first!).
    const fakeMise = path.join(fakeSysBin, 'mise');
    await writeFile(
      fakeMise,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const depth = Number(process.env.FAKE_MISE_DEPTH || '0') + 1;
if (depth > 3) {
  console.error('RECURSION_DETECTED');
  process.exit(99);
}
const args = process.argv.slice(2);
const installsRoot = ${JSON.stringify(miseInstallsRoot)};
const shimsDir = ${JSON.stringify(miseShims)};
if (args[0] === 'use') {
  const pkg = args[args.length - 1];
  const binDir = path.join(installsRoot, pkg, '1.0', 'bin');
  const binPath = path.join(binDir, pkg);
  if (!fs.existsSync(binPath)) {
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(binPath, '#!/bin/sh\\necho "cold-mise-installed"\\n', 'utf8');
    fs.chmodSync(binPath, 0o755);
  }
  process.exit(0);
}
if (args[0] === 'x') {
  const pkg = args[1];
  const sep = args.indexOf('--');
  const bin = args[sep + 1];
  const binArgs = args.slice(sep + 2);
  const installBinDir = path.join(installsRoot, pkg, '1.0', 'bin');
  const parts = String(process.env.PATH || '').split(':').filter(Boolean);
  const shimsIdx = parts.indexOf(shimsDir);
  const nextParts =
    shimsIdx >= 0
      ? [...parts.slice(0, shimsIdx), installBinDir, ...parts.slice(shimsIdx)]
      : [installBinDir, ...parts];
  const res = spawnSync(bin, binArgs, {
    stdio: 'inherit',
    env: { ...process.env, PATH: nextParts.join(':'), FAKE_MISE_DEPTH: String(depth) },
  });
  process.exit(res.status ?? 1);
}
process.exit(1);
`,
      'utf8'
    );
    await chmod(fakeMise, 0o755);

    assert.equal(await isMiseLazyWrapper(mytoolWrapper), true, 'detects mise lazy wrapper');
    assert.equal(await isMiseLazyWrapper(nativeBin), false, 'does not flag non-wrapper script');
    assert.equal(await isMiseLazyWrapper(realMytool), false, 'does not flag real mise binary');

    const hazardousPath = `${localBin}:${mytoolInstallBin}:${miseShims}:${fakeSysBin}:/usr/bin:/bin`;

    assert.equal(
      await findExecutableInPath('mytool', { PATH: hazardousPath }, 'linux'),
      realMytool,
      'prefers real mise binary over mise lazy-install wrapper even when ~/.local/bin is first'
    );
    assert.equal(
      await findExecutableInPath('nativebin', { PATH: hazardousPath }, 'linux'),
      nativeBin,
      'keeps normal PATH precedence for non-wrapper binaries in ~/.local/bin'
    );
    assert.equal(
      await findExecutableInPath('coldtool', { PATH: `${localBin}:${miseShims}:${fakeSysBin}:/usr/bin:/bin` }, 'linux'),
      coldtoolWrapper,
      'falls back to mise wrapper when tool is not yet installed in mise'
    );

    // Direct execFileAsync with hazardous PATH resolves to the real binary without recursion.
    const installedRun = await execFileAsync('mytool', [], {
      env: { ...process.env, HOME: fakeHome, PATH: hazardousPath },
      timeout: 5000,
    });
    assert.equal(installedRun.stdout.trim(), 'real-mise-binary');

    // Direct execFileAsync of a cold mise wrapper demotes wrapper dir after mise/shims -> no recursion!
    const coldRun = await execFileAsync(coldtoolWrapper, [], {
      env: { ...process.env, HOME: fakeHome, PATH: `${localBin}:${miseShims}:${fakeSysBin}:/usr/bin:/bin` },
      timeout: 5000,
    });
    assert.equal(coldRun.stdout.trim(), 'cold-mise-installed');
    assert.equal(
      await findExecutableInPath(
        'coldtool',
        { PATH: `${localBin}:${coldtoolInstallBin}:${miseShims}:/usr/bin:/bin` },
        'linux'
      ),
      path.join(coldtoolInstallBin, 'coldtool'),
      'once installed, subsequent resolution prefers the real mise binary'
    );

    // Direct POSIX spawn resolution & login-shell env delta helpers
    const nulEnv = parseShellEnvOutput('CODEX_HOME=/custom/codex\0HTTPS_PROXY=http://proxy:8080\0MULTILINE=line1\nline2\0');
    assert.deepEqual(nulEnv, {
      CODEX_HOME: '/custom/codex',
      HTTPS_PROXY: 'http://proxy:8080',
      MULTILINE: 'line1\nline2',
    });
    const nlEnv = parseShellEnvOutput(
      'CODEX_HOME=/mac/codex\nBASH_FUNC_foo%%=() {\n  echo hi\n}\nNOTE=hello\nworld\nfoo-bar=ignored\nHTTPS_PROXY=http://p:1\n'
    );
    assert.deepEqual(
      nlEnv,
      {
        CODEX_HOME: '/mac/codex',
        NOTE: 'hello\nworld',
        HTTPS_PROXY: 'http://p:1',
      },
      'non-identifier keys like BASH_FUNC_foo%% do not corrupt the preceding variable'
    );
    const envDelta = diffLoginShellEnv(
      {
        CODEX_HOME: '/custom/codex',
        SHLVL: '2',
        PWD: '/tmp',
        PATH: '/x',
        DISABLE_AUTO_UPDATE: 'true',
        UNCHANGED: 'same',
      },
      { UNCHANGED: 'same', SHLVL: '1' }
    );
    assert.deepEqual(envDelta, { CODEX_HOME: '/custom/codex' }, 'filters volatile keys and unchanged baseline vars');

    const overlaid = withLoginShellEnv(
      { EXISTING: 'base', OVERRIDDEN: 'caller', FORCE_COLOR: '0' },
      {
        delta: { CODEX_HOME: '/custom/codex', OVERRIDDEN: 'profile', DELETED_KEY: 'profile', FORCE_COLOR: '1' },
        baseline: { EXISTING: 'base', OVERRIDDEN: 'base', DELETED_KEY: 'base', FORCE_COLOR: '0' },
        overrides: { FORCE_COLOR: '0', NO_COLOR: '1' },
        platform: 'linux',
      }
    );
    assert.equal(overlaid.CODEX_HOME, '/custom/codex', 'applies login-shell exports missing from caller env');
    assert.equal(overlaid.OVERRIDDEN, 'caller', 'preserves explicit caller overrides');
    assert.equal(overlaid.DELETED_KEY, undefined, 'respects intentional deletions from baseline env');
    assert.equal(overlaid.FORCE_COLOR, '0', 'explicit overrides beat login-shell delta even when matching baseline');
    assert.equal(overlaid.NO_COLOR, '1');

    const proxied = withLoopbackNoProxy({ HTTP_PROXY: 'http://corp:8080', NO_PROXY: '*.internal', no_proxy: '*.internal' });
    assert.equal(proxied.NO_PROXY, '*.internal,127.0.0.1,localhost', 'appends loopback hosts to NO_PROXY');
    assert.equal(proxied.no_proxy, '*.internal,127.0.0.1,localhost', 'appends loopback hosts to lowercase no_proxy');
    const noProxyUntouched = withLoopbackNoProxy({ HOME: '/tmp' });
    assert.equal(noProxyUntouched.NO_PROXY, undefined, 'leaves env untouched when no proxy is configured');

    assert.equal(
      findExecutableInPathSync('mytool', { PATH: hazardousPath }, 'linux', { allowMiseWrapper: false }),
      realMytool,
      'sync lookup prefers real mise binary over lazy wrapper'
    );
    assert.equal(
      findExecutableInPathSync('coldtool', { PATH: `${localBin}:${miseShims}:${fakeSysBin}` }, 'linux', { allowMiseWrapper: false }),
      null,
      'sync direct lookup declines un-bypassed mise lazy wrapper so spawnSpecForArgv falls back to shell'
    );

    const directPosix = spawnSpecForArgv(['mytool', '--version'], {
      platform: 'linux',
      env: { PATH: hazardousPath },
      direct: true,
    });
    assert.equal(directPosix.command, realMytool);
    assert.deepEqual(directPosix.args, ['--version']);
    assert.equal(directPosix.options.shell, false);

    const wrapperFallback = spawnSpecForArgv(['coldtool', '--version'], {
      platform: 'linux',
      env: { PATH: `${localBin}:${miseShims}:${fakeSysBin}` },
      direct: true,
    });
    assert.equal(wrapperFallback.args[0], '-lc', 'un-bypassed mise lazy wrapper falls back to login shell');

    const aliasFallback = spawnSpecForArgv(['not-a-real-binary-xyz', '--flag'], {
      platform: 'linux',
      env: { PATH: hazardousPath },
      direct: true,
    });
    assert.equal(aliasFallback.args[0], '-lc', 'missing binary/shell alias falls back to login shell');

    const customShellFallback = spawnSpecForArgv(['mytool', '--version'], {
      platform: 'linux',
      env: { PATH: hazardousPath },
      shell: '/bin/bash',
      direct: true,
    });
    assert.equal(customShellFallback.command, '/bin/bash', 'explicit custom shell is honored');
    assert.equal(customShellFallback.args[0], '-lc');

    // runShellCommand with hazardous PATH in login shell also avoids recursion via inline guard.
    const shellRun = await runShellCommand(
      'mytool',
      5000,
      { HOME: fakeHome, PATH: hazardousPath },
      { shell: '/bin/bash' }
    );
    assert.equal(shellRun.stdout.trim(), 'real-mise-binary');

    // Sync PATH lookup caching: hits cache by (command, PATH, platform, allowMiseWrapper),
    // enforces max-size bound, and invalidates when commandPathCacheEpoch advances.
    {
      const cacheBinA = path.join(miseFixtureDir, 'cache-bin-a');
      const cacheBinB = path.join(miseFixtureDir, 'cache-bin-b');
      await mkdir(cacheBinA, { recursive: true });
      await mkdir(cacheBinB, { recursive: true });
      const cachedTool = path.join(cacheBinA, 'cached-sync-tool');
      await writeFile(cachedTool, '#!/bin/sh\necho ok\n', 'utf8');
      await chmod(cachedTool, 0o755);

      syncCommandPathCache.clear();
      const envA = { PATH: `${cacheBinA}:${cacheBinB}` };
      assert.equal(
        findExecutableInPathSync('cached-sync-tool', envA, 'linux', { allowMiseWrapper: true }),
        cachedTool,
        'initial sync lookup resolves executable'
      );

      // Remove binary from disk: cached lookup with identical key still returns cached path.
      await rm(cachedTool, { force: true });
      assert.equal(
        findExecutableInPathSync('cached-sync-tool', envA, 'linux', { allowMiseWrapper: true }),
        cachedTool,
        'repeat lookup hits syncCommandPathCache without re-probing filesystem'
      );

      // Different allowMiseWrapper or PATH key bypasses the cached entry.
      assert.equal(
        findExecutableInPathSync('cached-sync-tool', envA, 'linux', { allowMiseWrapper: false }),
        null,
        'allowMiseWrapper is part of the sync PATH cache key'
      );
      assert.equal(
        findExecutableInPathSync('cached-sync-tool', { PATH: cacheBinA }, 'linux', { allowMiseWrapper: true }),
        null,
        'env.PATH is part of the sync PATH cache key'
      );

      // Advancing commandPathCacheEpoch via resyncShellPath() invalidates cached sync lookups.
      await resyncShellPath();
      assert.equal(syncCommandPathCache.size, 0, 'resyncShellPath clears syncCommandPathCache');
      assert.equal(
        findExecutableInPathSync('cached-sync-tool', envA, 'linux', { allowMiseWrapper: true }),
        null,
        'post-resync lookup observes deleted binary'
      );

      // Bounded cache size never exceeds SYNC_COMMAND_PATH_CACHE_MAX_SIZE.
      assert.equal(SYNC_COMMAND_PATH_CACHE_TTL_MS, 5_000, 'positive sync PATH cache TTL is 5 seconds');

      // invalidateSyncCommandPathCache clears targeted command entries without touching others.
      syncCommandPathCache.clear();
      const otherTool = path.join(cacheBinB, 'other-sync-tool');
      await writeFile(otherTool, '#!/bin/sh\necho other\n', 'utf8');
      await chmod(otherTool, 0o755);
      await writeFile(cachedTool, '#!/bin/sh\necho ok\n', 'utf8');
      await chmod(cachedTool, 0o755);
      assert.equal(findExecutableInPathSync('cached-sync-tool', envA, 'linux'), cachedTool);
      assert.equal(findExecutableInPathSync('other-sync-tool', envA, 'linux'), otherTool);
      await rm(cachedTool, { force: true });
      await rm(otherTool, { force: true });
      invalidateSyncCommandPathCache('cached-sync-tool');
      assert.equal(findExecutableInPathSync('cached-sync-tool', envA, 'linux'), null, 'targeted invalidation drops stale command entry');
      assert.equal(findExecutableInPathSync('other-sync-tool', envA, 'linux'), otherTool, 'targeted invalidation preserves unrelated command entries');
      invalidateSyncCommandPathCache();
      assert.equal(syncCommandPathCache.size, 0, 'calling invalidateSyncCommandPathCache() with no arg clears entire cache');

      for (let i = 0; i < SYNC_COMMAND_PATH_CACHE_MAX_SIZE + 32; i += 1) {
        findExecutableInPathSync(`nonexistent-bounded-cmd-${i}`, { PATH: cacheBinB }, 'linux');
      }
      assert.ok(
        syncCommandPathCache.size <= SYNC_COMMAND_PATH_CACHE_MAX_SIZE,
        `expected syncCommandPathCache size <= ${SYNC_COMMAND_PATH_CACHE_MAX_SIZE}, got ${syncCommandPathCache.size}`
      );
      syncCommandPathCache.clear();
    }
  } finally {
    await rm(miseFixtureDir, { recursive: true, force: true });
  }
}


// A Bun global link can shadow the successful npm update. Detection, login
// and subsequent app-server spawns must agree, without rewriting PATH.
if (process.platform !== 'win32') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'provider-prefixes-'));
  const savedPath = process.env.PATH;
  try {
    const bun = path.join(root, '.bun/bin');
    const npm = path.join(root, 'brew/bin');
    const wrapper = path.join(root, 'wrapper/bin');
    const broken = path.join(root, 'broken/bin');
    for (const dir of [bun, npm, wrapper, broken]) await mkdir(dir, { recursive: true });
    for (const [command, pkg, old, current] of [
      ['claude', '@anthropic-ai/claude-code', '2.1.22', '2.1.358'],
      ['codex', '@openai/codex', '0.64.0', '0.180.0'],
    ]) {
      const install = async (dir, version, script) => {
        const base = dir === bun ? root : path.join(dir, '../lib');
        const module = path.join(base, 'node_modules', pkg);
        const target = path.join(module, dir === bun ? 'cli.js' : 'bin/' + command);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(path.join(module, 'package.json'), JSON.stringify({ name: pkg, version }));
        await writeFile(target, '#!/bin/sh\n' + script, { mode: 0o755 });
        await symlink(target, path.join(dir, command));
      };
      await install(bun, old, 'exit 1');
      await install(broken, '9.0.0', 'exit 1');
      await install(npm, current, 'echo "' + command + ' ' + current + '"');
      await writeFile(path.join(wrapper, command), '#!/bin/sh\nexit 2', { mode: 0o755 });
      const lookup = async (...dirs) => {
        commandPathCache.delete(command);
        process.env.PATH = dirs.join(':');
        return resolveCommandPath(command);
      };
      assert.equal(await lookup(wrapper, npm), path.join(wrapper, command), 'respect custom wrappers');
      assert.equal(await lookup(bun, broken), path.join(bun, command), 'require a working newer release');
      assert.equal(await lookup(bun, broken, npm), path.join(npm, command));
      assert.equal(spawnSpecForArgv([command, '--version'], { direct: true }).command, path.join(npm, command));
      assert.equal(spawnSpecForArgv([command], { direct: true, env: { PATH: bun } }).command, path.join(bun, command));
    }
  } finally {
    process.env.PATH = savedPath;
    commandPathCache.delete('claude');
    commandPathCache.delete('codex');
    await rm(root, { recursive: true, force: true });
  }
}

console.log('Shell env and focus cooldown tests passed.');
