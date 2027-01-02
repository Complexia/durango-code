import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ACTIVE, DONE, MAX_SNAPSHOT, normalizeTask, rankMachines, unavailable, validateId } from './policy.js';
import { checkedCwd, digest, gitRootAndRepo, readJobs, save, serialize, writePrivate } from './storage.js';
import { captureFleetFolder } from './folder.js';
import { captureFleetSnapshot } from './snapshot.js';
import { collectLogs, collectOutputs, readCollectedLog, sendInput, validateLog } from './transfer.js';
import { answerAgent, canAccept } from './agent-jobs.js';
import { validFleetOutput } from './supervisor.js';

const errorText = error => String(error?.message ?? error).slice(0, 1024);
const RETAIN = 7 * 86400_000;
const MAX_ACTIVE = 64;
const local = { ok: true, local: true };

// Compare like checks without retaining commands in completed receipts.
const checkKey = (repo, task) => digest(JSON.stringify([repo.key, task.targets, task.command, task.toolchains]));

function view(job) {
  const { id, label, status, machineName, reason, createdAt, threadId, exitCode, error, treeOid, outputsDir, finishedAt } = job;
  return { id, label, status, machineName, reason, createdAt, threadId, exitCode, error, treeOid, outputsDir, finishedAt };
}

export class FleetController {
  constructor({ directory, machines, dispatch, preferences, enabled, after }) {
    this.directory = directory;
    this.machines = machines;
    this.dispatch = dispatch;
    this.preferences = preferences;
    this.enabled = enabled;
    this.running = new Map();
    this.snapshots = new Map();
    this.persist = serialize();
    this.ready = Promise.resolve(after).then(() => this.recover());
    this.pending = new Map();
    this.probes = new Map();
  }

  async recover() {
    this.jobs = await readJobs(this.directory);
    await this.prune();
    this.wake();
  }

  async prune() {
    for (const job of this.jobs.values()) {
      if (!DONE.has(job.status) || !(job.finishedAt < Date.now() - RETAIN)) continue;
      this.jobs.delete(job.id);
      await fs.rm(this.dir(job), { recursive: true, force: true });
    }
  }

  dir(job) { return path.join(this.directory, job.id); }
  save(job) { return this.persist(() => save(path.join(this.dir(job), 'job.json'), job)); }
  active() { return !this.closed && this.enabled(); }
  async close(cancelQueued = false) {
    this.closed = true;
    clearTimeout(this.timer);
    await this.ready;
    if (cancelQueued) {
      // Disabling Fleet is an opt-out even for previously queued commands.
      // Keep the receipts of launched jobs for collection on reconnect.
      for (const job of this.jobs.values()) {
        if (!ACTIVE.has(job.status) || job.startSent) continue;
        if (!job.machineId) await this.finish(job, 'cancelled', 'Fleet was turned off before dispatch.');
        else {
          job.cancelRequested = true;
          await this.save(job);
        }
      }
    }
    await this.persist(() => {});
  }

  wake(ms = 0) {
    if (!this.active() || !this.jobs || ![...this.jobs.values()].some(j => ACTIVE.has(j.status))) return;
    if (this.timer && ms) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.active()) return;
      // Work is admitted by each host, never by a stale copy of its capacity.
      for (const job of this.jobs.values()) {
        if (!ACTIVE.has(job.status) || this.running.has(job.id) || job.retryAt > Date.now()) continue;
        this.launch(job);
      }
      this.wake(1500);
    }, ms);
    this.timer.unref?.();
  }

  async finish(job, status, error) {
    job.status = status;
    job.error = error;
    delete job.reason;
    job.finishedAt = Date.now();
    delete job.task.command;
    delete job.task.argv;
    await this.save(job);
    await fs.rm(path.join(this.dir(job), 'input'), { force: true });
  }

  capture(root, baseOid, treeOid, folder) {
    // Simultaneous checks for the same verified tree share the expensive read.
    const key = !folder && treeOid && [root, baseOid, treeOid].join('\0');
    if (key && this.snapshots.has(key)) return this.snapshots.get(key);
    const promise = (folder ? captureFleetFolder(root) : captureFleetSnapshot(root, { baseOid })).then(snapshot => {
      if (treeOid && snapshot.treeOid !== treeOid) {
        throw Object.assign(new Error('Workspace changed before the Fleet check started.'), { code: 'fleet_tree_changed' });
      }
      const input = Buffer.from(JSON.stringify(snapshot));
      if (input.length > MAX_SNAPSHOT) throw new Error('Fleet snapshot exceeds the transfer limit.');
      return { treeOid: snapshot.treeOid, baseOid: snapshot.baseOid, input, hash: digest(input) };
    }).finally(() => { if (key) this.snapshots.delete(key); });
    if (key) this.snapshots.set(key, promise);
    return promise;
  }

  async candidates(repo, task, pin, bytes) {
    const key = JSON.stringify([repo.key, repo.folder, task.kind]);
    if (!this.probes.has(key)) {
      const probe = Promise.resolve(this.machines(repo, task.kind)).finally(() => this.probes.delete(key));
      this.probes.set(key, probe);
    }
    const machines = (await this.probes.get(key)).map(machine => ({ ...machine }));
    if (pin && !machines.some(m => m.id === pin)) {
      const matches = machines.filter(m => m.name.toLowerCase() === pin.toLowerCase());
      if (matches.length !== 1) throw new Error('Choose a unique Fleet machine name or id.');
      pin = matches[0].id;
    }
    for (const m of machines) {
      if (!m.local && !repo.folder && !repo.key) m.reason = 'This Git repository has no Source id or origin';
      if (!m.local && !repo.folder && !m.projectId && !m.canClone) m.reason ||= 'Repository unavailable';
      if (task.kind === 'agent' && (m.local || !m.agent)) m.reason ||= 'Agent workspace unavailable';
      const runs = [...this.jobs.values()].filter(job => job.status === 'succeeded' && job.machineId === m.id &&
        job.task.kind === task.kind && job.repo.key === repo.key &&
        job.label === task.label && job.finishedAt > job.startedAt).slice(-6);
      if (runs.length) m.durationMs = runs.reduce((n, j) => n + j.finishedAt - j.startedAt, 0) / runs.length;
    }
    const ranked = rankMachines(machines, { ...task, pin, bytes });
    const remaining = machines.filter(m => pin ? m.id === pin : m.preference !== 'manual');
    let reason = remaining.map(m => m.name + ' · ' + (m.reason || unavailable(m.capacity, task.needs, task.toolchains) ||
      (m.capacity.onBattery ? 'On battery' : m.capacity.idleCores < 0.25 ? 'CPU busy' : 'Waiting for capacity'))).join(' / ');
    if (pin && !ranked.length) {
      const other = rankMachines(machines, { ...task, bytes })[0];
      if (other) reason += '. Pinned to this machine. ' + other.name + ' could run an unpinned job now.';
    }
    return { ranked, pin, reason: reason || 'No automatic workers. Add a machine or choose a worker explicitly.' };
  }

  checkLocally(ranked, key) {
    if (!ranked.length || ranked[0].local) return true;
    const here = ranked.find(m => m.local);
    if (!here || here.preference === 'spare' || here.capacity.freeSlots !== here.capacity.slots ||
        here.capacity.idleCores < 2) return false;
    // Only the check path can run directly in the caller's checkout. A fast
    // worker otherwise wins more often precisely when setup dominates the run.
    let latest;
    for (const job of this.jobs.values()) {
      if (job.checkKey === key && job.machineId === ranked[0].id && job.status === 'succeeded' &&
          job.finishedAt > (latest?.finishedAt ?? 0)) latest = job;
    }
    // On battery, keep just the very small checks for which transferring
    // and monitoring would cost several times the check itself.
    const ratio = here.capacity.onBattery ? 4 : 2;
    return !!latest && latest.workerMs < 3000 && latest.workerMs * ratio < latest.finishedAt - latest.createdAt;
  }

  views(parentId) {
    return [...this.jobs.values()].filter(job => !parentId || job.parentId === parentId)
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 100).map(view);
  }

  submit(input, kind, delegated) {
    const id = validateId(input.id ?? randomUUID());
    if (this.pending.has(id)) return this.pending.get(id);
    const promise = this.enqueue(input, kind, id, delegated).finally(() => this.pending.delete(id));
    this.pending.set(id, promise);
    return promise;
  }

  async enqueue(input, kind, id, delegated) {
    const check = kind === 'check';
    if (!this.active() || (check && !this.preferences().autoChecks)) {
      if (check) return local;
      throw new Error('Fleet is off.');
    }
    const prior = this.jobs.get(id);
    if (prior) return { ok: true, job: view(prior) };
    if ([...this.jobs.values()].filter(j => ACTIVE.has(j.status)).length + this.pending.size >= MAX_ACTIVE) {
      if (check) return local;
      throw new Error('The Fleet queue is full.');
    }
    if (typeof input.root !== 'string' || !path.isAbsolute(input.root)) throw new Error('Use an absolute project root.');
    if (input.folder && (kind !== 'job' || !(await fs.lstat(path.resolve(input.root))).isDirectory())) {
      throw new Error('Choose a regular input directory.');
    }
    const repo = input.folder === true && kind === 'job'
      ? { folder: true, root: await fs.realpath(input.root) }
      : await gitRootAndRepo(input.root);
    if (repo.root !== await fs.realpath(input.root)) throw new Error('Submit from the Git worktree root.');
    const task = normalizeTask({ ...input, kind, treeOid: input.treeOid ?? '0'.repeat(40) });
    if (task.outputs.some(name => !validFleetOutput(name))) throw new Error('Invalid Fleet output path.');
    if (!delegated) await checkedCwd(repo.root, task.cwd);
    if (check && (!repo.key || !input.treeOid || !input.baseOid || !Object.keys(task.toolchains).length)) return local;
    const { ranked, pin, reason } = await this.candidates(repo, task, input.machine);
    const key = check ? checkKey(repo, task) : undefined;
    if (check && this.checkLocally(ranked, key)) return local;
    if (kind === 'agent' && !ranked.length) throw new Error(reason);
    let snapshot;
    try {
      snapshot = delegated?.snapshot ?? await this.capture(repo.root, input.baseOid, input.treeOid, repo.folder);
    } catch (error) {
      // Unsupported input is safe to check in place. Nothing was sent.
      if (check && error.code !== 'fleet_tree_changed') return local;
      throw error;
    }
    if (!this.active()) throw new Error('Fleet was turned off.');
    if (delegated && !canAccept(this, delegated.parent)) throw new Error('Jobs from this remote agent are disabled.');
    const { treeOid, input: data, hash } = snapshot;
    task.treeOid = treeOid;
    const job = {
      id, task, label: task.label, status: 'queued', pin, treeOid, bytes: data.length, hash, repo, checkKey: key,
      baseOid: snapshot.baseOid, parentId: delegated?.parent.id,
      threadId: typeof input.threadId === 'string' ? input.threadId.slice(0, 200) : undefined,
      createdAt: Date.now(), reason: ranked.length ? 'Waiting for a worker' : reason,
    };
    await fs.mkdir(this.dir(job), { mode: 0o700 });
    await writePrivate(path.join(this.dir(job), 'input'), data);
    await this.save(job);
    if (!this.active()) {
      await this.finish(job, 'cancelled', 'Fleet was turned off before dispatch.');
      return { ok: true, job: view(job) };
    }
    this.jobs.set(id, job);
    this.launch(job);
    this.wake(1500);
    return { ok: true, job: view(job) };
  }

  launch(job) {
    if (!this.active() || this.running.has(job.id)) return;
    const running = this.advance(job).catch(async error => {
      if (!this.active() || DONE.has(job.status)) return;
      if (job.machineId) {
        // No response after an offer is ambiguous. Reconcile only with the
        // original worker. Never put it back into circulation on a timer.
        job.status = 'unreachable';
        job.reason = errorText(error);
        job.retryAt = Date.now() + 10_000;
        await this.save(job);
      } else {
        await this.finish(job, 'failed', errorText(error));
      }
    }).finally(() => this.running.delete(job.id));
    this.running.set(job.id, running);
    void running.catch(() => {});
  }

  async request(job, payload) {
    if (!this.active()) throw new Error('Fleet disabled.');
    if (job.cancelRequested && ['upload', 'start', 'output'].includes(payload.op)) throw new Error('Cancellation requested.');
    const reply = await this.dispatch(job.machineId, { ...payload, id: job.id });
    if (!this.active()) throw new Error('Fleet disabled.');
    if (!reply || typeof reply.ok !== 'boolean') throw new Error('Invalid Fleet worker response.');
    return reply;
  }

  async advance(job) {
    if (job.parentId && !job.startSent && !canAccept(this, this.jobs.get(job.parentId))) job.cancelRequested = true;
    if (job.cancelRequested && !job.machineId) return this.finish(job, 'cancelled');
    if (!job.machineId) {
      if (Date.now() - job.createdAt >= 24 * 3600_000) return this.finish(job, 'timed_out', 'No suitable worker became available within 24 hours.');
      const { ranked, reason } = await this.candidates(job.repo, job.task, job.pin, job.bytes);
      if (!this.active()) return;
      if (job.cancelRequested || (job.parentId && !canAccept(this, this.jobs.get(job.parentId)))) return this.finish(job, 'cancelled');
      let declined;
      for (const machine of ranked) {
        job.status = 'sending';
        job.machineId = machine.id;
        job.machineName = machine.name;
        job.reason = 'Reserving capacity';
        await this.save(job);
        const response = await this.request(job, {
          op: 'reserve', task: job.task, hash: job.hash, bytes: job.bytes,
          projectId: machine.projectId, repoKey: job.repo.key, repoId: job.repo.repoId,
          ...(machine.local ? { localRoot: job.repo.root } : {}),
        });
        if (response.ok) break;
        declined = response.error;
        delete job.machineId;
        delete job.machineName;
        if (job.cancelRequested) return this.finish(job, 'cancelled');
      }
      if (!job.machineId) {
        const next = declined || reason;
        const changed = job.status !== 'queued' || job.reason !== next;
        job.reason = next;
        job.status = 'queued';
        job.retryAt = Date.now() + 4000;
        return changed ? this.save(job) : undefined;
      }
    }

    let response = await this.request(job, { op: job.cancelRequested ? 'cancel' : 'status' });
    if (!response.ok) {
      if (response.missing) return this.finish(job, 'lost', 'The worker no longer has a receipt for this job.');
      throw new Error(response.error || 'The worker is unreachable.');
    }
    const request = message => this.request(job, message);
    if (response.job?.status === 'reserved' && !job.cancelRequested) {
      job.status = 'sending';
      job.reason = 'Sending snapshot';
      await this.save(job);
      await sendInput(path.join(this.dir(job), 'input'), job.bytes, response.job.offset, request);
      // Persist the ambiguity boundary before asking a peer to launch.
      job.startSent = true;
      await this.save(job);
      response = await request({ op: 'start' });
      if (!response.ok) throw new Error(response.error || 'Start not acknowledged.');
    }
    const remote = response.job;
    if (remote?.id !== job.id || remote.treeOid !== job.treeOid) return this.finish(job, 'failed', 'The worker returned a different snapshot.');
    if (!DONE.has(remote.status)) {
      if (response.agentRequest && remote.status === 'running' && job.task.kind === 'agent' && !job.cancelRequested) {
        const message = response.agentRequest;
        const reply = await answerAgent(this, job, message, request).catch(error => ({ ok: false, error: errorText(error) }));
        await request({ op: 'agentResult', ticket: message.ticket, reply: { ...reply, location: 'Original controller' } });
      }
      const previous = job.status;
      const reason = job.reason;
      job.status = remote.status === 'running' ? 'running' : 'sending';
      job.reason = job.cancelRequested ? 'Cancelling' : job.status === 'running' ? undefined : 'Preparing workspace';
      if (job.status === 'running') job.startedAt ||= Date.now();
      if (previous !== job.status || reason !== job.reason) await this.save(job);
      return;
    }

    const agent = job.task.kind === 'agent';
    if (!agent || remote.outputs?.length) {
      job.status = 'collecting';
      job.reason = 'Collecting logs and outputs';
      await this.save(job);
      try {
        if (!agent) {
          await collectLogs(this.dir(job), request);
          job.hasLog = true;
        }
        const outputs = agent ? ['changes.patch'] : job.task.outputs;
        if (remote.status === 'succeeded' && outputs.length && !job.cancelRequested) {
          job.outputsDir = await collectOutputs(this.dir(job), outputs, remote.outputs, request);
          job.outputBytes = remote.outputs.reduce((sum, entry) => sum + entry.size, 0);
        }
      } catch (error) {
        if (job.cancelRequested) return this.finish(job, 'cancelled');
        if (/Invalid |Partial output|unexpected output/.test(error.message)) return this.finish(job, 'failed', error.message);
        throw error;
      }
    }
    // Compute the interval on one clock. The controller and worker can disagree on wall time.
    if (job.checkKey && Number.isSafeInteger(remote.startedAt) && Number.isSafeInteger(remote.finishedAt) &&
        remote.finishedAt >= remote.startedAt) job.workerMs = remote.finishedAt - remote.startedAt;
    job.exitCode = Number.isInteger(remote.exitCode) ? remote.exitCode : null;
    job.startedAt ||= job.createdAt;
    await this.finish(job, job.cancelRequested && remote.status === 'succeeded' ? 'cancelled' : remote.status,
      remote.error && errorText(remote.error));
    // Clearing retained worker files is safe only after local persistence.
    void request({ op: 'received' }).catch(() => {});
  }

  async handle(input) {
    await this.ready;
    if (!this.active()) throw new Error('Fleet is off.');
    if (input.action === 'fleet') {
      const machines = await this.machines();
      const jobs = this.views();
      return { ok: true, machines, jobs };
    }
    if (input.action === 'check' || input.action === 'run') return this.submit(input, input.action === 'check' ? 'check' : 'job');
    const job = this.jobs.get(validateId(input.id));
    if (!job) throw new Error('Unknown Fleet job.');
    if (input.action === 'cancel' && ACTIVE.has(job.status)) {
      job.cancelRequested = true;
      job.reason = 'Cancellation requested';
      job.retryAt = 0;
      await this.save(job);
      this.wake();
    } else if (input.action === 'logs') {
      const offset = input.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid log offset.');
      const limit = input.limit ?? 131072;
      if (!Number.isSafeInteger(limit) || limit < 4 || limit > 131072) throw new Error('Invalid log limit.');
      if (job.hasLog) return { ok: true, ...await readCollectedLog(this.dir(job), offset, limit) };
      if (job.machineId && job.status === 'running') {
        const reply = await this.request(job, { op: 'logs', offset, limit }).catch(() => null);
        if (reply?.ok) return { ok: true, ...validateLog(reply, offset) };
      }
      return { ok: true, text: '', next: offset };
    } else if (!['status', 'cancel'].includes(input.action)) throw new Error('Unknown Fleet action.');
    return { ok: true, job: view(job) };
  }

  async prepareAgent(input, signal) {
    await this.ready;
    const allowJobs = input.fullAccess && this.preferences().trustedAgents?.includes(input.machine);
    const { job: { id } } = await this.submit({ ...input, allowJobs, label: 'Agent workspace' }, 'agent');
    const end = Date.now() + 150_000;
    for (;;) {
      const job = this.jobs.get(id);
      if (!this.active()) throw new Error('Fleet was turned off.');
      if (job.status === 'running') return id;
      if (DONE.has(job.status) || job.status === 'unreachable' || signal?.aborted || Date.now() >= end) {
        await this.handle({ action: 'cancel', id });
        throw new Error(job.error || job.reason || 'Could not prepare an agent workspace.');
      }
      await delay(300);
    }
  }
}
