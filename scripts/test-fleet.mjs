// Production scheduling, admission, artifact and restart paths. Only the
// hardware sample, network and agent renderer are simulated here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { applyReservations } from '../src/main/fleet/capacity.js';
import { FleetController } from '../src/main/fleet/controller.js';
import { fleetPanel } from '../src/main/fleet/panel.js';
import { DONE, GiB, fleetPreferences, normalizeTask, rankMachines, unavailable } from '../src/main/fleet/policy.js';
import { removeFleetWorkspace } from '../src/main/fleet/snapshot.js';
import { digest, gitRootAndRepo } from '../src/main/fleet/storage.js';
import { collectOutputs, validateLog } from '../src/main/fleet/transfer.js';
import { FleetWorker } from '../src/main/fleet/worker.js';

const sample = {
  cores: 8, idleCores: 6, availableBytes: 8 * GiB, totalBytes: 16 * GiB, diskBytes: 32 * GiB,
  platform: 'linux', arch: 'x64', slots: 2, cliSlots: 0, gpus: ['NVIDIA'], toolchains: { node: 'v24' },
};
const capacity = applyReservations(sample, []);
const member = { id: 'worker', name: 'Worker', preference: 'normal', capacity, agent: true, projectId: 'project' };
const local = { id: 'local', name: 'Here', local: true, preference: 'normal', capacity };
const ids = (list, settings) => rankMachines(list, settings).map(m => m.id);
assert.equal(fleetPreferences({ enabled: 'true' }).enabled, false);
assert.deepEqual({ ...fleetPreferences({ enabled: true, machines: { local: 'normal', a: 'manual', b: 'oops' } }).machines }, { a: 'manual' });
assert.deepEqual(ids([member, local]), ['local', 'worker']);
assert.equal(ids([{ ...member, preference: 'prefer' }, local])[0], 'worker');
assert.equal(ids([{ ...member, preference: 'prefer' }, local], { bytes: 100 * 1024 * 1024 })[0], 'local');
assert.deepEqual(ids([{ ...member, preference: 'manual' }]), []);
assert.deepEqual(ids([{ ...member, preference: 'manual' }], { pin: member.id }), ['worker']);
assert.deepEqual(ids([{ ...member, capacity: { ...capacity, onBattery: true } }]), []);
assert.deepEqual(ids([{ ...member, reason: 'Offline' }]), []);
assert.deepEqual(ids([{ ...member, capacity: { ...capacity, sampleAgeMs: 30000 } }]), []);
assert.deepEqual(ids([{ ...member, capacity: { ...capacity, idleCores: 0.05 } }]), []);
assert.equal(ids([{ ...member, availability: 0.2 }, { ...member, id: 'zz', availability: 1 }])[0], 'zz');
for (const needs of [{ platform: 'win32' }, { arch: 'arm64' }, { gpu: 'metal' }, { cpu: 12 }, { memoryBytes: 9 * GiB }]) {
  assert.deepEqual(ids([member], { needs, pin: member.id }), []);
}
assert.deepEqual(ids([member], { needs: { gpu: 'nvidia', cpu: 4 }, toolchains: { node: 'v24' } }), ['worker']);
assert.deepEqual(ids([member], { toolchains: { node: 'v26' } }), []);
const held = applyReservations({ ...sample, cliSlots: 1 }, [{ kind: 'check', needs: { cpu: 6, memoryBytes: GiB, gpu: 'any' } }]);
assert.equal(held.freeSlots, 1);
assert.equal(held.availableBytes, 7 * GiB);
assert.equal(unavailable(held, { gpu: 'any' }), 'GPU reserved');
assert.equal(unavailable(held, { cpu: 3 }), 'CPU reserved');
assert.throws(() => normalizeTask({ kind: 'job', command: 'x', outputs: ['../file'] }), /relative/);
assert.throws(() => validateLog({ text: 'x', next: 1 }, 1), /Invalid/);

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-scheduler-')));
const input = path.join(tmp, 'input');
const repo = path.join(tmp, 'repo');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sampleWorker = { ...sample, slots: 1 };
let agentState = 'running';
let worker;
let controller;
let heldBack = false;
let starts = 0;
let loseStart = false;
let peerAllowed = true;
let trustedAgents = ['worker'];
const createWorker = () => new FleetWorker({
  directory: path.join(tmp, 'worker'), authorized: () => peerAllowed,
  sample: async () => sampleWorker,
  resolveRepo: async (_, request) => request.task.folder ? { root: null } : { root: repo, projectId: 'project' },
  agentState: async () => agentState,
  stopAgent: () => { agentState = 'idle'; },
});
const createController = () => new FleetController({
  directory: path.join(tmp, 'controller'), enabled: () => true, preferences: () => ({ autoChecks: true, trustedAgents }),
  machines: async () => [local, { ...member, capacity: await worker.capacity(), reason: heldBack ? 'Offline' : null }],
  dispatch: async (machine, request) => {
    assert.equal(machine, member.id);
    const response = await worker.request('a', structuredClone(request));
    if (request.op === 'start') {
      starts++;
      if (loseStart) {
        loseStart = false;
        throw new Error('Lost acknowledgement');
      }
    }
    return structuredClone(response);
  },
});
const panel = (action, id) => fleetPanel({ worker, controller }, { action, id }, () => 'Tablet');
const run = async extra => (await controller.handle({
  action: 'run', root: input, machine: member.name, folder: true, hydrate: false, command: 'exit 1', ...extra,
})).job;
async function until(id, test) {
  for (let i = 0; i < 300; i++) {
    const receipt = controller.jobs.get(id);
    const { job } = await controller.handle({ action: 'status', id });
    if (test(job)) return job;
    if (DONE.has(job.status)) assert.fail(JSON.stringify(job));
    receipt.retryAt = 0;
    controller.wake();
    await wait(30);
  }
  assert.fail('Job did not settle ' + JSON.stringify(await controller.handle({ action: 'status', id })));
}
const terminal = id => until(id, job => DONE.has(job.status));

try {
  await fs.mkdir(input);
  await fs.writeFile(path.join(input, 'content.txt'), 'before');
  await fs.mkdir(repo);
  git(repo, 'init', '-q');
  git(repo, 'config', 'orion.cloudrepoid', 'test');
  await fs.writeFile(path.join(repo, 'tracked'), 'base');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  await fs.writeFile(path.join(repo, 'tracked'), 'my local edits');
  await assert.rejects(collectOutputs(tmp, ['out'], [{ path: 'out/../content.txt', size: 1 }], assert.fail), /unexpected/);
  await assert.rejects(collectOutputs(tmp, ['out'], [{ path: 'out', size: 1 }],
    async () => ({ ok: true, data: '', next: 0, done: true })), /Partial/);

  worker = createWorker();
  await worker.ready;
  const request = {
    op: 'reserve', bytes: 1, hash: digest('x'),
    task: { kind: 'job', command: 'exit 0', folder: true, treeOid: '1'.repeat(40) },
  };
  const a = randomUUID();
  const b = randomUUID();
  const replies = await Promise.all([worker.request('a', { ...request, id: a }), worker.request('b', { ...request, id: b })]);
  assert.equal(replies.filter(r => r.ok).length, 1, 'Two controllers must never reserve the same slot');
  const [owner, id, other] = replies[0].ok ? ['a', a, 'b'] : ['b', b, 'a'];
  assert.equal((await worker.request(other, { op: 'cancel', id })).missing, true);
  assert.equal((await worker.request(owner, { ...request, id })).ok, true);
  assert.equal((await worker.request(owner, { op: 'start', id })).ok, false);
  assert.equal((await worker.request(owner, { op: 'upload', id, data: 'eA==', offset: 1 })).ok, false);
  assert.equal((await worker.request(owner, { op: 'cancel', id })).job.status, 'cancelled');
  assert.equal((await worker.capacity()).freeSlots, 1);
  // A host with completed receipts wakes only hourly when idle. The next
  // reservation must switch it back to its active timer, even if the
  // controller disconnects without ever sending another request.
  await worker.close();
  worker = createWorker();
  await worker.ready;
  const idleSweep = worker.timer;
  assert.ok(idleSweep);
  const resumed = randomUUID();
  assert.equal((await worker.request(owner, { ...request, id: resumed })).ok, true);
  assert.notEqual(worker.timer, idleSweep, 'An idle worker must resume polling for expired offers');
  assert.equal((await worker.request(owner, { op: 'cancel', id: resumed })).job.status, 'cancelled');
  peerAllowed = false;
  assert.equal((await worker.request(owner, { op: 'capacity' })).ok, false);
  peerAllowed = true;

  controller = createController();
  await controller.ready;
  // A quick check pays more for worktree setup than for its command. Only
  // switch to in-place execution when the same check has an idle local slot.
  const sampleCheck = { checkKey: 'suite', machineId: member.id, createdAt: 100, finishedAt: 4100,
    workerMs: 300, status: 'succeeded' };
  controller.jobs.set('history', sampleCheck);
  assert.equal(controller.checkLocally([member, local], 'suite'), true);
  assert.equal(controller.checkLocally([member, local], 'other'), false);
  assert.equal(controller.checkLocally([member], 'suite'), false);
  assert.equal(controller.checkLocally([member, { ...local, preference: 'spare' }], 'suite'), false);
  for (const pressure of [{ idleCores: 0.5 }, { freeSlots: 1 }]) {
    assert.equal(controller.checkLocally([member, { ...local, capacity: { ...capacity, ...pressure } }], 'suite'), false);
  }
  const battery = { ...local, capacity: { ...capacity, onBattery: true } };
  assert.equal(controller.checkLocally([member, battery], 'suite'), true);
  controller.jobs.set('newer', { ...sampleCheck, finishedAt: 4200, workerMs: 1500 });
  assert.equal(controller.checkLocally([member, battery], 'suite'), false);
  assert.equal(controller.checkLocally([member, local], 'suite'), true);
  controller.jobs.set('newer', { ...sampleCheck, finishedAt: 6100, workerMs: 4500 });
  assert.equal(controller.checkLocally([member, local], 'suite'), false);
  controller.jobs.delete('newer');
  controller.jobs.delete('history');
  heldBack = true;
  const waiting = await run();
  assert.match(waiting.reason, /Offline.*Here could run/);
  await controller.close(true);
  heldBack = false;
  controller = createController();
  await controller.ready;
  assert.equal((await terminal(waiting.id)).status, 'cancelled');
  assert.equal(starts, 0, 'Turning Fleet back on must not launch previously queued jobs');

  loseStart = true;
  const options = {
    id: randomUUID(), command: undefined, outputs: ['copy.txt'],
    argv: [process.execPath, '-e', "require('fs').copyFileSync('content.txt','copy.txt'); console.log('copied');"],
  };
  const [job, joined] = await Promise.all([run(options), run(options)]);
  assert.equal(job.id, joined.id);
  await fs.writeFile(path.join(input, 'content.txt'), 'after');
  await until(job.id, view => view.status === 'unreachable');
  await controller.close();
  await worker.close();
  worker = createWorker();
  await worker.ready;
  controller = createController();
  await controller.ready;
  const finished = await terminal(job.id);
  assert.equal(finished.status, 'succeeded', finished.error);
  assert.equal(starts, 1);
  assert.equal(await fs.readFile(path.join(finished.outputsDir, 'copy.txt'), 'utf8'), 'before');
  assert.match((await panel('logs', job.id)).text, /copied/);
  assert.equal((await panel('outputs', job.id)).directory, finished.outputsDir);
  assert.equal((await panel('fleet')).storage.reclaimableBytes > 0, true);
  assert.ok((await panel('clean')).removed > 0);
  await assert.rejects(panel('outputs', job.id), /No outputs/);
  assert.equal(await fs.readFile(path.join(input, 'content.txt'), 'utf8'), 'after');
  assert.equal((await run(options)).status, 'succeeded', 'Cleanup must retain the launch receipt');

  const failed = await terminal((await run()).id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 1);
  assert.equal(starts, 2);
  const long = await run({ command: undefined, argv: [process.execPath, '-e', 'setTimeout(()=>{},20000)'] });
  await until(long.id, view => view.status === 'running');
  await panel('cancel', long.id);
  assert.equal((await terminal(long.id)).status, 'cancelled');

  // The prepared checkout is resolved by the host and can be claimed once,
  // by the correct owner and project. Only edits since dispatch come back.
  const expected = await gitRootAndRepo(repo);
  assert.equal(expected.key, digest('source:test'));
  const agent = await controller.prepareAgent({ root: repo, machine: member.id, fullAccess: true });
  await assert.rejects(worker.claimAgent('b', agent, 'project', 't'), /unavailable/);
  await assert.rejects(worker.claimAgent('a', agent, 'different', 't'), /unavailable/);
  const checkout = await worker.claimAgent('a', agent, 'project', 'token');
  await assert.rejects(worker.claimAgent('a', agent, 'project', 'repeated'), /unavailable/);
  assert.equal(await fs.readFile(path.join(checkout, 'tracked'), 'utf8'), 'my local edits');
  await worker.linkAgent(agent, 'token', 'thread');
  await fs.writeFile(path.join(checkout, 'addition'), 'agent work');
  // One-way pairing is preserved. Only this specifically linked agent
  // can ask its original controller to run a job against the edited tree.
  sampleWorker.slots = 2;
  const delegated = async input => {
    const timer = setInterval(() => controller.wake(), 25);
    try { return await worker.agentJobs.submit('thread', input, AbortSignal.timeout(10_000)); }
    finally { clearInterval(timer); }
  };
  await assert.rejects(worker.agentJobs.submit('other', { action: 'fleet' }), /permission/);
  await assert.rejects(delegated({ action: 'check' }), /Only job/);
  await assert.rejects(delegated({ action: 'run', root: input, folder: true }), /assigned/);
  assert.equal((await delegated({ action: 'cancel', id: job.id })).ok, false);
  const childInput = {
    action: 'run', root: checkout, machine: member.id, hydrate: false, outputs: ['copy'],
    argv: [process.execPath, '-e', "require('fs').copyFileSync('addition','copy');console.log('delegated job')"],
  };
  trustedAgents = [];
  assert.match((await delegated(childInput)).error, /disabled/);
  trustedAgents = [member.id];
  const child = await delegated(childInput);
  assert.equal(child.ok, true, child.error);
  assert.equal(child.location, 'Original controller');
  const done = await terminal(child.job.id);
  assert.equal(done.status, 'succeeded', done.error);
  assert.equal(await fs.readFile(path.join(done.outputsDir, 'copy'), 'utf8'), 'agent work');
  assert.deepEqual((await delegated({ action: 'fleet' })).jobs.map(job => job.id), [done.id]);
  assert.match((await delegated({ action: 'logs', id: done.id })).text, /delegated job/);
  assert.equal(controller.jobs.get(done.id).task.allowJobs, false, 'A job cannot submit another job');
  assert.equal(controller.jobs.get(done.id).parentId, agent);
  agentState = 'done';
  const receipt = await terminal(agent);
  assert.equal(receipt.status, 'succeeded', receipt.error);
  await assert.rejects(delegated({ action: 'fleet' }), /permission/);
  const patch = path.join(receipt.outputsDir, 'changes.patch');
  git(repo, 'apply', '--check', patch);
  assert.doesNotMatch(await fs.readFile(patch, 'utf8'), /my local edits/);
  await panel('clean');
  assert.equal(await fs.readFile(path.join(checkout, 'addition'), 'utf8'), 'agent work');
  await removeFleetWorkspace(repo, checkout);
  console.log('Fleet scheduling, access, fault recovery, storage and agent results passed.');
} finally {
  await controller?.close();
  await worker?.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
