// Exercise Fleet across two real, independently paired Remote engines with
// isolated profiles, deterministic capacity and local account proofs.
// Run with bun run test:fleet-remote.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import fs from 'node:fs';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { CHUNK_BYTES, DONE, GiB } from '../src/main/fleet/policy.js';

const host = process.argv[2] === '--host' && !!process.send;
const tmp = host ? process.argv[3] : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-remote-')));
const workerHome = path.join(tmp, 'worker');
const home = host ? workerHome : path.join(tmp, 'controller');
const repo = path.join(home, 'repo');
const fleetDirectory = path.join(home, '.durango', 'fleet');
const discovery = path.join(fleetDirectory, 'desktop.json');
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
  ORION_TEST_USERDATA: path.join(home, 'profile'), ORION_TEST_SAFE_STORAGE: '0', ORION_TEST_PACKAGED: '0',
});
fs.mkdirSync(process.env.ORION_TEST_USERDATA, { recursive: true });
register('./remote-control-loader.mjs', import.meta.url);
const engine = await import('../src/main/remote-control.js');
const agent = { id: 'fixture-agent', status: 'idle' };
const user = { id: 'user_fixture' };
const sessionToken = randomUUID();
const deps = {
  fleetDirectory,
  fleetHostOnly: host,
  fleetAgent: host,
  fleetAgentState: async id => id === agent.id ? agent.status : undefined,
  fleetSample: async () => ({
    platform: process.platform, arch: process.arch, cores: host ? 6 : 2, idleCores: host ? 6 : 2,
    totalBytes: 24 * GiB, availableBytes: 20 * GiB, diskBytes: 100 * GiB, slots: 2, cliSlots: 0,
    onBattery: false, gpus: [], toolchains: { node: process.version },
  }),
  readSession: async () => ({ token: sessionToken, user }),
  createRemotePairingProof: async ({ token, challenge, machineId }) => {
    assert.equal(token, sessionToken);
    return Buffer.from(JSON.stringify({ userId: user.id, challenge, machineId })).toString('base64url');
  },
  verifyRemotePairingProof: async ({ proof, challenge, machineId }) => {
    const payload = JSON.parse(Buffer.from(proof, 'base64url'));
    return payload.challenge === challenge && payload.machineId === machineId ? payload.userId : null;
  },
  readStoreState: async () => ({ projects: [{ id: 'p1', path: repo, name: 'fleet fixture' }] }),
  readThreadsFile: async () => ({ threads: [] }),
  readThreadsIndex: async () => ({ entries: [
    { shell: { id: 'restricted', accessMode: 'read-only' } },
    { shell: { id: 'hop', accessMode: 'full-access', remoteHopDepth: 1 } },
  ] }),
  getAppVersion: () => '0.0.0-test',
  broadcast: () => 0,
  // Stand in for the renderer, including its claim before starting a turn.
  dispatchRendererCommand({ commandId, command }) {
    if (!host || command.kind !== 'runTurn') return 0;
    success(engine.claimRemoteCommand({ commandId, threadId: agent.id }));
    agent.command = command;
    agent.status = 'running';
    success(engine.resolveRemoteCommand({ commandId, ok: true, threadId: agent.id }));
    return 1;
  },
};

function success(result) {
  assert.equal(result.ok, true, result.error);
  return result;
}

async function configure(fleet, port) {
  success(await engine.configureRemoteControl({ enabled: true, allowIncoming: host, connectionMode: 'direct', port, fleet }));
  await engine.fleet.settle();
}

async function runHost() {
  process.once('disconnect', () => process.exit());
  // Bind directly to avoid a race with other tests over the port.
  let port;
  for (let attempt = 0; ; attempt++) {
    port = randomInt(10_000, 30_000);
    await configure(undefined, port);
    const state = engine.getRemoteControlState().host;
    if (state.listening) break;
    if (attempt >= 7 || !state.error?.includes('EADDRINUSE')) assert.fail(state.error || 'No Remote listener');
  }
  assert(!fs.existsSync(fleetDirectory));
  const counts = { upload: 0, output: 0, start: 0, agentInput: 0 };
  const request = engine.fleet.request;
  engine.fleet.request = (device, message) => {
    if (Object.hasOwn(counts, message.op)) counts[message.op]++;
    return request(device, message);
  };
  const { code } = success(engine.startRemotePairing());
  process.send({ port, code });
  for await (const [action] of on(process, 'message')) {
    if (action === 'stop') return;
    if (action === 'agent' || action === 'agent-done') {
      if (action === 'agent-done') agent.status = 'done';
      process.send({ command: agent.command, canDelegate: engine.fleet.canDelegate(agent.id) });
      continue;
    }
    if (action.delegate) {
      process.send(await engine.fleet.delegate(action.threadId || agent.id, action.delegate, AbortSignal.timeout(10_000)));
      continue;
    }
    if (action === 'legacy') {
      deps.hostFeatures = []; // Next handshake simulates a pre-Fleet host.
    } else if (action !== 'stats') {
      const [device] = engine.getRemoteControlState().host.devices;
      await configure({
        enabled: action !== 'off', machines: {}, blockedDevices: action === 'block' ? [device.id] : [],
      }, port);
    }
    assert(!fs.existsSync(discovery), 'A host-only worker must never advertise a controller bridge');
    process.send(counts);
  }
}

function git(cwd, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' }).trim();
}

function prepareRepos(input) {
  fs.mkdirSync(path.join(repo, 'app'), { recursive: true });
  fs.mkdirSync(workerHome);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env.local\n');
  const file = path.join(repo, 'app', 'file.txt');
  fs.writeFileSync(file, 'base');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  git(workerHome, 'clone', '-q', repo, 'repo');
  for (const root of [repo, path.join(workerHome, 'repo')]) {
    git(root, 'config', '--local', 'orion.cloudrepoid', 'fleet-fixture');
  }
  fs.writeFileSync(file, 'staged');
  git(repo, 'add', 'app/file.txt');
  fs.writeFileSync(file, 'unstaged');
  fs.writeFileSync(path.join(repo, 'app', 'input.bin'), input);
  fs.writeFileSync(path.join(repo, 'app', '.env.local'), 'ignored');
}

// Transmitted as the job's command. Files outside the snapshot provide an
// explicit synchronization point so a slow CI runner cannot miss the outage.
function runJob() {
  const fs = require('node:fs');
  const path = require('node:path');
  const assert = require('node:assert/strict');
  const home = process.argv[1];
  assert.equal(require('node:os').homedir(), home);
  assert.equal(process.env.DURANGO_FLEET_WORKER, '1');
  assert.equal(fs.readFileSync('file.txt', 'utf8'), 'unstaged');
  assert(!fs.existsSync('.env.local'));
  fs.appendFileSync(path.join(home, 'starts'), '1');
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(home, 'resume'))) return;
    clearInterval(timer);
    fs.mkdirSync('artifacts');
    fs.copyFileSync('input.bin', 'artifacts/result.bin');
    console.log('done on worker');
    fs.writeFileSync(path.join(home, 'finished'), '');
  }, 30);
}

const handle = async input => success(await engine.fleet.handle(input));
async function until(probe, description) {
  const deadline = Date.now() + 25_000;
  do {
    const result = await probe();
    if (result) return result;
    await delay(60);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

async function finishedJob(id) {
  return until(async () => {
    const { job } = await handle({ action: 'status', id });
    return DONE.has(job.status) && job;
  }, 'completion of ' + id);
}

async function exerciseAgent(machine, enrolled, hostAction) {
  const trusted = { ...enrolled, trustedAgents: [machine.id] };
  await configure(trusted);
  const { projectId, machineId } = success(await engine.fleet.choose({
    projectPath: repo, remoteOnly: true, includeChanges: true,
  }));
  assert.equal(machineId, machine.id);
  assert.equal(projectId, 'p1');
  const fleetJobId = await engine.fleet.prepareAgent({
    root: repo, machine: machineId, threadId: 'origin', fullAccess: true,
  }, AbortSignal.timeout(20_000));
  assert.equal((await hostAction('agent')).canDelegate, false);
  const turn = {
    machineId, projectId, fleetJobId, prompt: 'Update the fixture', fromAgent: true,
    accessMode: 'full-access', hopDepth: 1, spawnedBy: { threadId: 'origin' },
  };
  assert.equal((await engine.runRemoteTurn({ ...turn, projectId: 'wrong' })).ok, false);
  assert.equal((await engine.runRemoteTurn({ ...turn, fromAgent: false })).ok, false);
  const { threadId } = success(await engine.runRemoteTurn(turn));
  assert.equal(threadId, agent.id);
  assert.equal((await engine.runRemoteTurn(turn)).ok, false, 'A workspace cannot be claimed twice');
  const { command, canDelegate } = await hostAction('agent');
  assert.equal(command.spawnedBy.threadId, 'origin');
  assert.equal(command.fromAgent, true);
  assert.equal(command.hopDepth, 1);
  assert.equal(command.accessMode, 'full-access');
  assert.equal(canDelegate, true);
  const root = fs.realpathSync(command.fleetWorkingDir);
  assert(root.startsWith(path.join(workerHome, '.durango', 'fleet') + path.sep));
  assert.equal(path.basename(path.dirname(root)), fleetJobId);
  assert.equal(path.resolve(git(root, 'rev-parse', '--show-toplevel')), root);
  assert(!fs.existsSync(path.join(root, 'app', '.env.local')));
  assert.equal(fs.readFileSync(path.join(root, 'app', 'file.txt'), 'utf8'), 'edited after submission');
  fs.writeFileSync(path.join(root, 'app', 'file.txt'), 'remote agent edit\n');
  fs.writeFileSync(path.join(root, 'app', 'new.txt'), 'created by agent\n');

  // The trusted turn may send its edited snapshot to the original controller,
  // but cannot delegate a different checkout or inspect unrelated jobs.
  const delegate = input => hostAction({ delegate: input, threadId });
  assert.equal((await hostAction({ delegate: { action: 'fleet' }, threadId: 'hop' })).ok, false);
  const request = {
    action: 'run', machine: 'local', root, hydrate: false, timeoutMs: 10_000,
    command: `node -e "console.log(require('node:os').homedir(), require('node:fs').readFileSync('app/file.txt', 'utf8'))"`,
  };
  assert.equal((await delegate({ ...request, root: path.join(workerHome, 'repo') })).ok, false);
  assert.equal((await delegate({ action: 'status', id: fleetJobId })).ok, false);
  await configure(enrolled);
  assert.equal((await delegate(request)).ok, false, 'Revoking trust must block new jobs');
  await configure(trusted);
  const launched = success(await delegate(request));
  assert.equal(launched.location, 'Original controller');
  const child = await finishedJob(launched.job.id);
  assert.equal(child.status, 'succeeded', child.error);
  assert.equal(child.threadId, 'origin');
  const logs = success(await delegate({ action: 'logs', id: child.id, offset: 0 }));
  assert(logs.text.includes(home));
  assert.match(logs.text, /remote agent edit/);
  assert((await hostAction('stats')).agentInput > 1);

  await hostAction('agent-done');
  const result = await finishedJob(fleetJobId);
  assert.equal(result.status, 'succeeded', result.error);
  assert.equal(result.threadId, 'origin');
  assert.equal((await hostAction('agent')).canDelegate, false);
  assert.equal((await delegate(request)).ok, false);
  const patch = path.join(result.outputsDir, 'changes.patch');
  assert(fs.realpathSync(patch).startsWith(fleetDirectory + path.sep));
  const changes = fs.readFileSync(patch, 'utf8');
  assert.match(changes, /-edited after submission/);
  assert.match(changes, /\+remote agent edit/);
  assert.match(changes, /\+created by agent/);
  assert.doesNotMatch(changes, /input\.bin/);
  git(repo, 'apply', '--check', patch);
  assert.equal(git(repo, 'show', ':app/file.txt'), 'staged');
  assert.equal(fs.readFileSync(path.join(repo, 'app', 'file.txt'), 'utf8'), 'edited after submission');
  assert(!fs.existsSync(path.join(repo, 'app', 'new.txt')));
  assert.equal(git(path.join(workerHome, 'repo'), 'status', '--porcelain'), '');
}

async function exercise(child, input) {
  const receive = async () => (await once(child, 'message', { signal: AbortSignal.timeout(12_000) }))[0];
  const hostAction = action => {
    const reply = receive();
    child.send(action);
    return reply;
  };
  const { code, port } = await receive();
  await configure();
  const { machine } = success(await engine.pairWithRemoteHost({ host: '127.0.0.1', code, port }));
  const peer = { machineId: machine.id };
  const checkRemote = async () => {
    assert.equal(engine.getRemoteControlState().machines[0].status, 'connected');
    const { snapshot } = success(await engine.fetchRemoteSnapshot(peer));
    assert(snapshot.projects.some(p => p.id === 'p1'));
    const result = success(await engine.execOnRemoteMachine({ ...peer, projectId: 'p1', command: 'echo remote-ok' }));
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /remote-ok/);
  };
  const fleet = () => handle({ action: 'fleet' });
  const worker = async () => (await fleet()).machines.find(m => m.id === machine.id);
  const enrolled = { enabled: true, machines: { [machine.id]: 'prefer' } };
  const run = {
    action: 'run', id: randomUUID(), root: repo, cwd: 'app', outputs: ['artifacts'], timeoutMs: 30_000,
    argv: [process.execPath, '-e', '(' + runJob.toString() + ')()', workerHome], hydrate: false,
    needs: { platform: process.platform, cpu: 4, memoryBytes: GiB }, toolchains: { node: process.version },
  };

  success(await engine.connectRemoteMachine(peer));
  await checkRemote();
  assert.equal((await engine.fleet.handle(run)).ok, false);
  assert(!fs.existsSync(fleetDirectory));
  assert(!fs.existsSync(path.join(workerHome, '.durango', 'fleet')));

  await configure({ enabled: true, machines: {}, autoChecks: false });
  const initial = JSON.parse(fs.readFileSync(discovery, 'utf8'));
  assert.equal(initial.autoChecks, false);
  assert.equal(await worker(), undefined, 'Pairing alone must not enroll a worker');
  await configure(enrolled);
  assert.match((await worker()).reason, /Enable Fleet/);
  await hostAction('on');
  const active = await worker();
  assert.equal(active.preference, 'prefer');
  assert.equal(active.capacity?.freeSlots, 2, active.reason);
  assert.equal(active.capacity.cores, 6);
  assert.equal(active.capacity.platform, process.platform);
  await until(() => JSON.parse(fs.readFileSync(discovery, 'utf8')).autoChecks, 'updated check preferences');
  for (const threadId of ['restricted', 'hop']) {
    assert.equal((await engine.fleet.handle({ ...run, threadId })).ok, false);
    assert.equal((await handle({ action: 'check', threadId })).local, true);
  }
  await hostAction('block');
  const blocked = await worker();
  assert.equal(blocked.capacity, undefined);
  assert.match(blocked.reason, /Fleet/);
  await checkRemote();
  await hostAction('on');
  assert.deepEqual((await fleet()).jobs, []);

  // Only the remote worker satisfies the CPU requirement. The caller never
  // pins it. Both input and output cross more than one encrypted frame.
  const { job } = await handle(run);
  fs.writeFileSync(path.join(repo, 'app', 'file.txt'), 'edited after submission');
  const status = async () => (await handle({ action: 'status', id: job.id })).job;
  const logs = async () => (await handle({ action: 'logs', id: job.id })).text;
  await until(async () => {
    const state = await status();
    if (DONE.has(state.status)) assert.fail(state.error || await logs() || state.status);
    return state.status === 'running' && fs.existsSync(path.join(workerHome, 'starts'));
  }, 'worker to start');
  assert.equal((await worker()).capacity.freeSlots, 1);
  assert.equal((await handle(run)).job.status, 'running', 'A retried submission must join the running job');

  await configure({ enabled: false });
  assert(!fs.existsSync(discovery));
  assert.equal((await engine.fleet.handle({ action: 'status', id: job.id })).ok, false);
  await checkRemote();
  success(engine.disconnectRemoteMachine(peer));
  fs.writeFileSync(path.join(workerHome, 'resume'), '');
  await until(() => fs.existsSync(path.join(workerHome, 'finished')), 'completion while disconnected');
  success(await engine.connectRemoteMachine(peer));
  await configure(enrolled);
  assert(JSON.parse(fs.readFileSync(discovery, 'utf8')).token !== initial.token, 'Re-enabling rotates the CLI token');
  const result = await finishedJob(job.id);
  assert.equal(result.status, 'succeeded', result.error || await logs());
  assert.equal(result.exitCode, 0);
  assert.equal(result.machineName, machine.name);
  assert.equal(result.treeOid, job.treeOid);
  assert.match(await logs(), /done on worker/);
  assert(fs.readFileSync(path.join(result.outputsDir, 'artifacts', 'result.bin')).equals(input));
  assert.equal((await handle(run)).job.status, 'succeeded');
  assert.equal(fs.readFileSync(path.join(workerHome, 'starts'), 'utf8'), '1');
  assert.equal(git(path.join(workerHome, 'repo'), 'status', '--porcelain'), '');
  assert.equal(git(repo, 'show', ':app/file.txt'), 'staged');
  assert.equal(fs.readFileSync(path.join(repo, 'app', 'file.txt'), 'utf8'), 'edited after submission');
  const counts = await hostAction('stats');
  assert(counts.upload > 1 && counts.output > 1);
  assert.equal(counts.start, 1);
  await exerciseAgent(machine, enrolled, hostAction);

  await configure({ enabled: true, machines: {} });
  assert.equal(await worker(), undefined);
  assert.equal((await engine.fleet.handle({ ...run, id: randomUUID(), machine: machine.id })).ok, false);
  await checkRemote();
  await hostAction('off');
  await checkRemote();
  success(engine.disconnectRemoteMachine(peer));
  await hostAction('on');
  await hostAction('legacy');
  success(await engine.connectRemoteMachine(peer));
  await configure(enrolled);
  assert.match((await worker()).reason, /Update Durango Code/);
  assert.equal((await handle({
    action: 'check', root: repo, treeOid: job.treeOid, baseOid: git(repo, 'rev-parse', 'HEAD'),
    targets: ['test'], command: 'node --test', toolchains: { node: process.version },
  })).local, true);
  await checkRemote();
  success(await engine.removeRemoteMachine(peer));
  assert.equal(await worker(), undefined);
  assert.equal((await engine.connectRemoteMachine(peer)).ok, false);
  assert.equal((await fleet()).jobs.length, 3);
}

let child;
try {
  await engine.initRemoteControl(deps);
  if (host) {
    await runHost();
  } else {
    const input = randomBytes(CHUNK_BYTES + 65_536);
    prepareRepos(input);
    child = fork(fileURLToPath(import.meta.url), ['--host', tmp], { execArgv: ['--no-warnings'] });
    await exercise(child, input);
  }
} finally {
  try {
    engine.shutdownRemoteControl();
    await engine.waitForRemoteControlPersistence();
    if (host && process.connected) process.disconnect();
    if (child?.connected) {
      fs.writeFileSync(path.join(workerHome, 'resume'), '');
      const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
      child.send('stop');
      const [code] = await exited;
      assert.equal(code, 0, 'Remote host failed to stop cleanly');
    }
  } finally {
    if (child?.connected) child.kill();
    if (!host) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}
if (!host) console.log('Fleet over Remote TCP passed');
