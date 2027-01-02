import fs from 'node:fs/promises';
import path from 'node:path';
import { DONE, validateId } from './policy.js';

const incoming = 'incoming:';

function received(job, name) {
  const { id, task, status, createdAt, threadId, exitCode, error, finishedAt } = job;
  return {
    id: incoming + id, incoming: true, label: task.label, machineName: name,
    status, createdAt, threadId, exitCode, error, treeOid: task.treeOid, finishedAt,
  };
}

async function size(file) {
  const stat = await fs.lstat(file).catch(() => null);
  return stat?.isFile() ? stat.size : 0;
}

// Count only Durango's retained logs and artifacts, excluding transient
// checkouts and agent workspaces. The latter may have uncommitted user edits.
// A worker keeps undelivered results for a disconnected controller.
async function retained(session, remove) {
  const { controller, worker } = session;
  const report = { bytes: 0, reclaimableBytes: 0, completed: 0, removed: 0 };
  for (const owner of [controller, worker]) {
    for (const job of owner.jobs.values()) {
      if (!DONE.has(job.status) || job.status === 'lost' || job.cleared) continue;
      const remote = owner === worker;
      const eligible = !remote || job.delivered;
      const dir = remote ? path.join(owner.dir(job), 'process') : owner.dir(job);
      const log = path.join(dir, 'log');
      if (job.logBytes == null) job.logBytes = await size(log);
      const bytes = job.logBytes + (remote
        ? (job.outputs ?? []).reduce((sum, entry) => sum + entry.size, 0) : job.outputBytes || 0);
      report.bytes += bytes;
      if (!eligible || !(bytes || job.outputsDir || job.outputs?.length)) continue;
      report.completed++;
      report.reclaimableBytes += bytes;
      if (!remove) continue;
      if (!controller.active()) throw new Error('Fleet was turned off.');
      // Paths are derived from validated job ids, never from a controller
      // response or user-supplied artifact path.
      if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Unexpected Fleet storage path.');
      await fs.rm(log, { force: true });
      if (remote) {
        for (let i = 0; i < (job.outputs?.length || 0); i++) await fs.rm(path.join(dir, 'output-' + i), { force: true });
      } else {
        await fs.rm(path.join(dir, 'outputs'), { recursive: true, force: true });
        delete job.outputsDir;
        delete job.hasLog;
      }
      job.cleared = true;
      await owner.save(job);
      report.removed++;
    }
  }
  return report;
}

// The local Settings panel can administer received work. These actions are
// never exposed on a peer, to an agent, or to the CLI discovery endpoint.
export async function fleetPanel(session, input, ownerName) {
  const { worker, controller } = session;
  await Promise.all([worker.ready, controller.ready]);
  if (!controller.active()) throw new Error('Fleet is off.');
  const { action } = input;
  if (action === 'clean') {
    const { removed } = await retained(session, true);
    return { ok: true, removed };
  }
  if (action === 'fleet') {
    const [report, storage] = await Promise.all([controller.handle(input), retained(session, false)]);
    const jobs = [...worker.jobs.values()].filter(job => !controller.jobs.has(job.id))
      .map(job => received(job, ownerName(job.owner)));
    return { ...report, storage, jobs: [...jobs, ...report.jobs].sort((a, b) => b.createdAt - a.createdAt).slice(0, 100) };
  }
  if (action === 'outputs') {
    const job = controller.jobs.get(validateId(input.id));
    if (!job?.outputsDir || job.status !== 'succeeded') throw new Error('No outputs available.');
    const directory = path.join(controller.dir(job), 'outputs');
    if (!(await fs.lstat(directory)).isDirectory()) throw new Error('Invalid Fleet outputs folder.');
    return { ok: true, directory };
  }
  if (action !== 'cancel' && action !== 'logs') throw new Error('Unknown Fleet action.');
  if (!input.id?.startsWith(incoming)) return controller.handle(input);
  const id = validateId(input.id.slice(incoming.length));
  const job = worker.jobs.get(id);
  if (!job) throw new Error('Unknown Fleet job.');
  return worker.request(job.owner, { op: action, id, offset: input.offset }, true);
}
