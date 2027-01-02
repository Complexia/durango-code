import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveLoginShell } from '../shell-env.js';
import { CHUNK_BYTES, DONE, MAX_OUTPUT, MiB } from './policy.js';
import { privateDir, save } from './storage.js';
import { runSupervisor } from './supervisor-runner.js';

const startupGrace = 30_000;
const limits = { logBytes: 16 * MiB, outputBytes: MAX_OUTPUT, entries: 2048, startupGrace };
const processDir = (dir) => path.join(dir, 'process');
const pending = (state) => state?.status === 'starting' || state?.status === 'running';

// Output names cross platforms. Reject aliases, path traversal, device names
// and metadata even when a directory was requested rather than a single file.
export function validFleetOutput(value) {
  return typeof value === 'string' && value.isWellFormed() && Buffer.byteLength(value) <= 512 && value.split('/').every((part) =>
    part && !/[<>:"|?*\\\x00-\x1f]|[. ]$/.test(part) &&
    !/^(?:\.git|\.durango|\.ssh|\.aws|\.gnupg|\.kube|\.envrc|\.env(?:\..*)?|\.dev\.vars(?:\..*)?|\.npmrc|\.netrc)$/i.test(part) &&
    !/^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
  );
}

// No extra unpacked file for Electron or the CLI bundle. Only built-ins,
// constants and the two closed functions are part of the bootstrap source.
const program = '(' + runSupervisor.toString() + ')(' +
  "require('node:fs'),require('node:path'),require('node:child_process')," +
  validFleetOutput.toString() + ',' + JSON.stringify(limits) + ')';

const validArgv = (args) => Array.isArray(args) && Boolean(args[0]) &&
  args.every((arg) => typeof arg === 'string' && !arg.includes('\0'));

function environment(env = {}) {
  if (!env || typeof env !== 'object' || Array.isArray(env) || Object.entries(env).some(([key, value]) =>
    !key || /[=\0]/.test(key) || typeof value !== 'string' || value.includes('\0')
  )) throw new Error('Invalid worker environment.');
  return Object.fromEntries(Object.entries(env));
}

async function launchRequest(dir, { cwd, command, argv, timeoutMs, outputs = [], env, prepare }) {
  if (!path.isAbsolute(cwd)) throw new Error('Fleet requires an absolute working directory.');
  const workingDir = await fs.realpath(cwd);
  if (!(await fs.stat(workingDir)).isDirectory()) throw new Error('Invalid Fleet working directory.');
  const relative = path.relative(workingDir, dir);
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
    throw new Error('Keep Fleet process metadata outside its working directory.');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > Number.MAX_SAFE_INTEGER - Date.now()) {
    throw new Error('Invalid Fleet timeout.');
  }
  if (argv === undefined ? typeof command !== 'string' || !command.trim() || command.includes('\0')
    : command !== undefined || !validArgv(argv)) throw new Error('Supply one Fleet command or argument list.');
  if (prepare && !validArgv(prepare.argv)) throw new Error('Invalid Fleet preparation command.');
  if (!Array.isArray(outputs) || outputs.length > limits.entries || !outputs.every(validFleetOutput)) {
    throw new Error('Invalid Fleet output paths.');
  }
  const payload = JSON.stringify({
    cwd: workingDir, command, argv, timeoutMs, outputs, env: environment(env),
    shell: argv ? undefined : resolveLoginShell(),
    prepare: prepare ? { argv: prepare.argv, env: environment(prepare.env) } : undefined,
  });
  if (Buffer.byteLength(payload) > MiB) throw new Error('Fleet process request is too large.');
  return payload;
}

const lost = (startedAt) => ({
  status: 'lost', startedAt, finishedAt: Date.now(), exitCode: null,
  error: 'The Fleet supervisor stopped reporting. The command may still be running.',
});

async function openRegular(file, retries = 0) {
  // Windows lacks O_NOFOLLOW. On other platforms also refuse to block on
  // something that has replaced the file (such as a pipe).
  if (process.platform === 'win32' && !(await fs.lstat(file)).isFile()) throw new Error('Invalid Fleet file.');
  const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    // A supervisor replaces its state atomically. If it did so between
    // open and fstat, read the new receipt and discard the unlinked inode.
    if (stat.nlink === 0 && retries > 0) {
      await handle.close();
      return openRegular(file, retries - 1);
    }
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid Fleet file.');
    return { handle, size: stat.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readState(root) {
  let dir;
  try {
    dir = await fs.lstat(root);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const startedAt = dir.birthtimeMs || dir.ctimeMs;
  if (!dir.isDirectory()) return lost(startedAt);
  let file;
  try {
    file = await openRegular(path.join(root, 'state.json'), 2);
    if (file.size > 2 * MiB) return lost(startedAt);
    const state = JSON.parse(await file.handle.readFile('utf8'));
    if (!Number.isSafeInteger(state?.startedAt) || (!pending(state) && !DONE.has(state?.status))) return lost(startedAt);
    return state;
  } catch (error) {
    // A concurrent start may have won the directory claim but not yet
    // written its first atomic state. Never relaunch an abandoned claim.
    if (error.code === 'ENOENT') return { status: 'starting', startedAt };
    if (error instanceof SyntaxError || !error.code || error.code === 'ELOOP') return lost(startedAt);
    throw error;
  } finally {
    await file?.handle.close();
  }
}

export async function fleetProcessStatus(dir) {
  const root = processDir(dir);
  const state = await readState(root);
  if (!pending(state)) return state;
  const { pid, deadline, ...result } = state;
  if (state.status === 'starting') return Date.now() > state.startedAt + startupGrace ? lost(state.startedAt) : result;
  // An old PID might have been reused. A missed deadline bounds the time a
  // stale owner can look alive. Never signal it except for the liveness probe.
  if (Number.isSafeInteger(pid) && pid > 0 && Date.now() <= deadline + startupGrace) {
    try {
      process.kill(pid, 0);
      return result;
    } catch (error) {
      if (error.code !== 'ESRCH') return result;
    }
  }
  // It may have committed its final result between the read and the probe.
  const final = await readState(root);
  return pending(final) ? lost(state.startedAt) : final;
}

// A private directory is both an atomic, cross-process launch claim and a
// permanent deduplication key for all retries of this job.
export async function startFleetProcess(dir, spec) {
  const existing = await fleetProcessStatus(dir);
  if (existing) return existing;
  const parent = await fs.realpath(path.dirname(dir));
  const payload = await launchRequest(path.join(parent, path.basename(dir)), spec);
  await privateDir(dir);
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Invalid Fleet process directory.');
  const root = processDir(dir);
  try {
    await fs.mkdir(root, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') return fleetProcessStatus(dir);
    throw error;
  }
  const startedAt = Date.now();
  const receipt = path.join(root, 'state.json');
  await save(receipt, { status: 'starting', startedAt });
  try {
    // A host launched under another workspace or Git hook must not run a
    // job against that checkout's index, thread or check reservation.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(?:GIT_|DURANGO_FLEET_|DURANGO_(?:THREAD_ID|CHECK_SLOT|WS|WS_INDEX)$)/i.test(key)
    ));
    const runner = spawn(process.execPath, ['-e', program, String(startedAt)], {
      cwd: root,
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      detached: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
    });
    runner.stdin.on('error', () => {}); // The supervisor owns errors after spawn.
    await once(runner, 'spawn');
    runner.unref();
    await new Promise((resolve) => runner.stdin.end(payload, resolve));
  } catch (error) {
    await save(receipt, { status: 'failed', startedAt, finishedAt: Date.now(), exitCode: null, error: error.message });
  }
  return fleetProcessStatus(dir);
}

export async function cancelFleetProcess(dir) {
  let state = await fleetProcessStatus(dir);
  if (!pending(state)) return state;
  await fs.writeFile(path.join(processDir(dir), 'cancel'), '', { flag: 'wx', mode: 0o600 }).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  for (let i = 0; i < 40 && pending(state); i++) {
    await sleep(50);
    state = await fleetProcessStatus(dir);
  }
  return state;
}

async function readChunk(file, offset, limit, expected) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('Invalid Fleet read range.');
  }
  const { handle, size } = await openRegular(file);
  try {
    if (expected !== undefined && size !== expected) throw new Error('Invalid Fleet output file.');
    if (offset > size) throw new Error('Offset past the end of the Fleet file.');
    const buffer = Buffer.allocUnsafe(Math.min(limit, CHUNK_BYTES, size - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    return { data: buffer.subarray(0, bytesRead), done: offset + bytesRead >= size };
  } finally {
    await handle.close();
  }
}

export async function readFleetLog(dir, offset = 0, limit = 131072, raw = false) {
  return readLogFile(path.join(processDir(dir), 'log'), offset, limit, { dir, raw });
}

export async function readLogFile(file, offset, limit, { dir, raw } = {}) {
  const chunk = await readChunk(file, offset, limit).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (raw) return { data: chunk?.data.toString('base64') ?? '', next: offset + (chunk?.data.length ?? 0) };
  if (!chunk) return { text: '', next: offset };
  let bytes = chunk.data.length;
  // The cursor counts bytes. Don't replace a split UTF-8 character on both
  // sides of a page boundary, even for single-byte log consumers.
  if (bytes && chunk.data[bytes - 1] >= 0x80) {
    let index = bytes - 1;
    while (index > 0 && index >= bytes - 3 && (chunk.data[index] & 0xc0) === 0x80) index--;
    const first = chunk.data[index];
    const width = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
    if (index + width > bytes && (!chunk.done || (dir && pending(await fleetProcessStatus(dir))))) {
      if (index === 0 && !chunk.done) return readLogFile(file, offset, width, { dir });
      bytes = index;
    }
  }
  return { text: chunk.data.toString('utf8', 0, bytes), next: offset + bytes };
}

export async function readFleetOutput(dir, relative, offset = 0, limit = CHUNK_BYTES) {
  const state = await fleetProcessStatus(dir);
  const index = state?.status === 'succeeded' && Array.isArray(state.outputs) && validFleetOutput(relative)
    ? state.outputs.findIndex((entry) => entry.path === relative) : -1;
  if (index < 0) throw new Error('Undeclared or unavailable Fleet output.');
  const file = path.join(processDir(dir), 'output-' + index);
  const { data, done } = await readChunk(file, offset, limit, state.outputs[index].size);
  return { data: data.toString('base64'), next: offset + data.length, done };
}
