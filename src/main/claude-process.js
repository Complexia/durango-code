import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';

const DEFAULT_FORCE_KILL_DELAY_MS = 1500;
const DEFAULT_STDERR_DRAIN_GRACE_MS = 200;

// Run in Durango Code's Node-capable Electron binary, outside the app's
// process group. The IPC channel acts as an ownership lease: even if the app
// crashes or receives SIGKILL, the OS closes the IPC pipe, waking this
// supervisor to reap both Claude's process group and any separate-session
// descendant trees (such as Bash tool subshells and build/test suites) that
// Claude spawned. Keep this program self-contained so it runs cleanly from
// packaged builds without an unpacked helper file.
const supervisorSource = String.raw`
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');

const [command, args, forceKillDelayMs = 1500] = JSON.parse(process.argv[1]);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const sendIpc = (payload) => {
  if (!process.connected || typeof process.send !== 'function') return;
  try {
    process.send(payload);
  } catch {}
};

const readProcessTable = () => {
  if (process.platform === 'win32') return [];
  const rows = [];
  if (process.platform === 'linux') {
    let entries;
    try {
      entries = fs.readdirSync('/proc');
    } catch {
      return rows;
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      try {
        const stat = fs.readFileSync('/proc/' + entry + '/stat', 'utf8');
        const closeIdx = stat.lastIndexOf(')');
        if (closeIdx === -1) continue;
        const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
        const state = fields[0];
        const ppid = Number(fields[1]);
        const pgid = Number(fields[2]);
        if (state === 'Z') continue;
        if (Number.isInteger(ppid) && Number.isInteger(pgid)) {
          rows.push({ pid, ppid, pgid });
        }
      } catch {}
    }
    return rows;
  }
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid='], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 3) continue;
      const pid = Number(parts[0]);
      const ppid = Number(parts[1]);
      const pgid = Number(parts[2]);
      if (Number.isInteger(pid) && Number.isInteger(ppid) && Number.isInteger(pgid)) {
        rows.push({ pid, ppid, pgid });
      }
    }
  } catch {}
  return rows;
};

let child;
try {
  child = spawn(command, args, {
    env,
    stdio: [0, 1, 2],
    detached: process.platform !== 'win32',
    windowsHide: true,
    windowsVerbatimArguments:
      process.platform === 'win32' && /(?:^|[/\\\\])cmd(?:\.exe)?$/i.test(String(command)),
  });
} catch (error) {
  sendIpc({
    type: 'spawnError',
    message: error?.message ?? String(error),
    code: error?.code,
    errno: error?.errno,
    syscall: error?.syscall,
    path: error?.path,
  });
  if (!process.connected) console.error(error?.message ?? String(error));
  process.exit(1);
}

let stopping = false;
let reapDescendants = false;
let exitCode = 0;
let forceTimer;
let exitTimer;
let pollTimer;

// Descendant process groups and individual PIDs captured before/during stop.
// Only process groups whose leader is itself a descendant are signaled as a
// group (-pgid), so an unrelated parent/session group is never targeted.
const trackedLeaderPgids = new Set();
const trackedDirectPids = new Set();
const trackedAllPids = new Set();

const snapshotDescendants = () => {
  if (process.platform === 'win32' || !child?.pid) return;
  const rows = readProcessTable();
  if (rows.length === 0) return;
  let supervisorPgid = process.pid;
  const childrenByPpid = new Map();
  for (const row of rows) {
    if (row.pid === process.pid) supervisorPgid = row.pgid;
    let list = childrenByPpid.get(row.ppid);
    if (!list) {
      list = [];
      childrenByPpid.set(row.ppid, list);
    }
    list.push(row);
  }
  const visited = new Set([child.pid, process.pid]);
  const queue = [child.pid];
  const descendants = [];
  while (queue.length > 0) {
    const current = queue.shift();
    const kids = childrenByPpid.get(current);
    if (!kids) continue;
    for (const kid of kids) {
      if (visited.has(kid.pid) || kid.pid <= 1) continue;
      visited.add(kid.pid);
      descendants.push(kid);
      queue.push(kid.pid);
    }
  }
  for (const desc of descendants) {
    trackedAllPids.add(desc.pid);
    if (
      desc.pgid === desc.pid &&
      desc.pid > 1 &&
      desc.pid !== process.pid &&
      desc.pid !== supervisorPgid &&
      desc.pid !== child.pid
    ) {
      trackedLeaderPgids.add(desc.pid);
    }
  }
  for (const desc of descendants) {
    if (
      desc.pid > 1 &&
      desc.pid !== process.pid &&
      desc.pid !== child.pid &&
      desc.pgid !== child.pid &&
      !trackedLeaderPgids.has(desc.pgid)
    ) {
      trackedDirectPids.add(desc.pid);
    }
  }
};

const pidAlive = (target) => {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
};

const anyAlive = () => {
  if (!child?.pid) return false;
  if (process.platform === 'win32') {
    return child.exitCode === null && child.signalCode === null;
  }
  if (pidAlive(-child.pid)) return true;
  if (!reapDescendants) return false;
  for (const pgid of trackedLeaderPgids) {
    if (pidAlive(-pgid)) return true;
  }
  for (const pid of trackedAllPids) {
    if (pidAlive(pid)) return true;
  }
  return false;
};

const signalTargets = (signal) => {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('error', () => {
      try {
        child.kill(signal);
      } catch {}
    });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {}
  if (!reapDescendants) return;
  for (const pgid of trackedLeaderPgids) {
    try {
      process.kill(-pgid, signal);
    } catch {}
  }
  for (const pid of trackedDirectPids) {
    try {
      process.kill(pid, signal);
    } catch {}
  }
};

const finish = () => {
  clearTimeout(forceTimer);
  clearTimeout(exitTimer);
  clearInterval(pollTimer);
  process.exit(exitCode);
};

const stop = ({ killDescendants = false } = {}) => {
  if (killDescendants) {
    reapDescendants = true;
    snapshotDescendants();
  }
  if (stopping) {
    if (killDescendants) signalTargets('SIGTERM');
    return;
  }
  stopping = true;
  signalTargets('SIGTERM');
  forceTimer = setTimeout(() => {
    if (reapDescendants) snapshotDescendants();
    signalTargets('SIGKILL');
  }, forceKillDelayMs);
  exitTimer = setTimeout(finish, forceKillDelayMs + 250);
  pollTimer = setInterval(() => {
    if (!anyAlive()) finish();
  }, 25);
  if (!anyAlive()) finish();
};

process.on('disconnect', () => stop({ killDescendants: true }));
process.on('message', (message) => {
  if (message?.type === 'stop') stop({ killDescendants: true });
});
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => stop({ killDescendants: true }));
}

child.on('error', (error) => {
  sendIpc({
    type: 'spawnError',
    message: error?.message ?? String(error),
    code: error?.code,
    errno: error?.errno,
    syscall: error?.syscall,
    path: error?.path,
  });
  if (!process.connected) console.error(error?.message ?? String(error));
  exitCode = 1;
  stop({ killDescendants: false });
});

child.on('exit', (code, signal) => {
  sendIpc({ type: 'childExit', code, signal });
  if (!stopping) exitCode = code ?? (signal ? 1 : 0);
  stop({ killDescendants: false });
});

// The owner may have exited before this program installed its listeners.
if (!process.connected) stop({ killDescendants: true });
`;

/**
 * Spawns a Claude Code CLI process behind a detached parent-death supervisor
 * that conforms to `@anthropic-ai/claude-agent-sdk`'s `SpawnedProcess`
 * interface. When the app exits, crashes, or is killed, the IPC channel closes
 * and the supervisor reaps both Claude's process group and any separate-session
 * descendants (e.g. Bash tool subshells and build/test suites).
 */
export const spawnSupervisedClaudeProcess = (
  spawnOptions,
  {
    stderr,
    forceKillDelayMs = DEFAULT_FORCE_KILL_DELAY_MS,
    stderrDrainGraceMs = DEFAULT_STDERR_DRAIN_GRACE_MS,
  } = {}
) => {
  const { command, args = [], cwd, env = process.env, signal } = spawnOptions ?? {};
  const supervisor = spawn(
    process.execPath,
    ['-e', supervisorSource, JSON.stringify([command, args, forceKillDelayMs])],
    {
      cwd,
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      // An owner process-group kill must leave the supervisor alive long
      // enough to observe IPC EOF and reap Claude's process tree.
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    }
  );

  const emitter = new EventEmitter();
  const stderrDecoder = new StringDecoder('utf8');
  let childExit = null;
  let finalCode = null;
  let finalSignal = null;
  let supervisorExited = false;
  let stderrClosed = false;
  let exitDelivered = false;
  let spawnErrorEmitted = false;
  let killed = false;
  let stderrGraceTimer = null;

  const requestStop = (sig = 'SIGTERM') => {
    killed = true;
    if (supervisorExited) return false;
    if (process.platform === 'win32' && sig !== 'SIGKILL') {
      if (supervisor.connected) {
        try {
          supervisor.send({ type: 'stop' });
          return true;
        } catch {}
      }
      try {
        supervisor.disconnect();
        return true;
      } catch {}
    }
    try {
      return supervisor.kill(sig);
    } catch {
      return false;
    }
  };

  const onAbort = () => {
    requestStop('SIGTERM');
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const cleanupSignal = () => {
    signal?.removeEventListener?.('abort', onAbort);
  };

  const deliverExit = () => {
    if (exitDelivered) return;
    exitDelivered = true;
    if (stderrGraceTimer) {
      clearTimeout(stderrGraceTimer);
      stderrGraceTimer = null;
    }
    cleanupSignal();
    emitter.emit('exit', finalCode, finalSignal);
    if (supervisor.stderr && !supervisor.stderr.destroyed) {
      if (typeof supervisor.stderr.unref === 'function') supervisor.stderr.unref();
      else supervisor.stderr.destroy();
    }
  };

  // Always drain stderr so a chatty CLI can never deadlock on a full pipe
  // buffer, even when the caller did not pass a `stderr` callback.
  if (supervisor.stderr) {
    supervisor.stderr.on('data', (chunk) => {
      if (exitDelivered) return;
      const text = stderrDecoder.write(chunk);
      if (text && typeof stderr === 'function') {
        try {
          stderr(text);
        } catch {}
      }
    });
    supervisor.stderr.on('error', () => {});
    supervisor.stderr.once('close', () => {
      const tail = stderrDecoder.end();
      if (!exitDelivered && tail && typeof stderr === 'function') {
        try {
          stderr(tail);
        } catch {}
      }
      stderrClosed = true;
      if (supervisorExited) deliverExit();
    });
  } else {
    stderrClosed = true;
  }

  supervisor.on('message', (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'spawnError' && !spawnErrorEmitted) {
      spawnErrorEmitted = true;
      const err = new Error(message.message || 'Failed to spawn Claude Code process.');
      if (message.code !== undefined) err.code = message.code;
      if (message.errno !== undefined) err.errno = message.errno;
      if (message.syscall !== undefined) err.syscall = message.syscall;
      if (message.path !== undefined) err.path = message.path;
      emitter.emit('error', err);
      return;
    }
    if (message.type === 'childExit') {
      childExit = {
        code: message.code ?? null,
        signal: message.signal ?? null,
      };
    }
  });

  supervisor.on('error', (error) => {
    if (spawnErrorEmitted) return;
    spawnErrorEmitted = true;
    cleanupSignal();
    emitter.emit('error', error);
  });

  supervisor.once('exit', (code, sig) => {
    supervisorExited = true;
    finalCode = childExit ? childExit.code : code;
    finalSignal = childExit ? childExit.signal : sig;
    if (stderrClosed) {
      deliverExit();
    } else {
      stderrGraceTimer = setTimeout(deliverExit, stderrDrainGraceMs);
      stderrGraceTimer.unref?.();
    }
  });

  return {
    stdin: supervisor.stdin,
    stdout: supervisor.stdout,
    get pid() {
      return supervisor.pid;
    },
    get killed() {
      return killed || supervisor.killed;
    },
    get exitCode() {
      return supervisorExited ? finalCode : null;
    },
    get signalCode() {
      return supervisorExited ? finalSignal : null;
    },
    kill(sig = 'SIGTERM') {
      return requestStop(sig);
    },
    on(event, listener) {
      emitter.on(event, listener);
    },
    once(event, listener) {
      emitter.once(event, listener);
    },
    off(event, listener) {
      emitter.off(event, listener);
    },
  };
};

export const createClaudeProcessSpawner = (options = {}) => (spawnOptions) =>
  spawnSupervisedClaudeProcess(spawnOptions, options);
