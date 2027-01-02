import fs from 'node:fs/promises';
import path from 'node:path';
import { AgentJobs } from './agent-jobs.js';
import { saveAgentPatch } from './agent-output.js';
import { createSampler, applyReservations } from './capacity.js';
import { normalizeTask, unavailable, validateId, CHUNK_BYTES, DONE, MAX_SNAPSHOT } from './policy.js';
import { checkedCwd, digest, readJobs, save, serialize } from './storage.js';
import { restoreFleetFolder, removeFleetFolder } from './folder.js';
import { restoreFleetSnapshot, removeFleetWorkspace } from './snapshot.js';
import {
  startFleetProcess, fleetProcessStatus, cancelFleetProcess, readFleetLog, readFleetOutput,
} from './supervisor.js';

const OFFER_TTL = 3 * 60_000;
const RETENTION = 7 * 86400_000;
const PREPARING = new Set(['reserved', 'preparing']);
const failure = error => ({ ok: false, error: error?.message ?? String(error) });

function result(job) {
  return {
    id: job.id, status: job.status, treeOid: job.task.treeOid, createdAt: job.createdAt,
    exitCode: job.exitCode, error: job.error, outputs: job.outputs, offset: job.offset,
    startedAt: job.startedAt, finishedAt: job.finishedAt, label: job.task.label,
  };
}

// A worker owns reservations, input offsets and receipts across controller
// connections. Admitting a second offer always sees the first reservation,
// including while a snapshot is still in transit.
export class FleetWorker {
  constructor({ directory, authorized, resolveRepo, sample, cli, activeThreads, agentState, stopAgent, after }) {
    this.directory = directory;
    this.authorized = authorized;
    this.resolveRepo = resolveRepo;
    this.sample = sample ?? createSampler(directory);
    this.cli = cli;
    this.activeThreads = activeThreads;
    this.agentState = agentState;
    this.stopAgent = stopAgent;
    this.background = new Set();
    this.agentJobs = new AgentJobs(this);
    this.lock = serialize();
    this.ready = Promise.resolve(after).then(() => this.recover());
  }

  dir(job) { return path.join(this.directory, job.id); }
  checkout(job) { return path.join(this.dir(job), 'workspace'); }
  processDir(job) { return this.dir(job); }
  file(job) { return path.join(this.dir(job), 'snapshot'); }
  save(job) { return save(path.join(this.dir(job), 'job.json'), job); }

  async recover() {
    this.jobs = await readJobs(this.directory);
    for (const job of this.jobs.values()) {
      if (job.status === 'preparing') {
        // The launch boundary may have been crossed. Never start it again.
        const receipt = await fleetProcessStatus(this.processDir(job)).catch(() => null);
        if (!receipt) {
          await this.finish(job, { status: 'lost', error: 'The host restarted during preparation.' });
          continue;
        }
        job.status = 'running';
      }
      await this.refresh(job);
    }
    await this.clean();
    this.schedule();
  }

  async close() {
    this.closed = true;
    this.agentJobs.close();
    clearTimeout(this.timer);
    await this.ready;
    await Promise.allSettled([...this.background]);
    await this.lock(() => {});
  }

  track(task) {
    this.background.add(task);
    void task.finally(() => this.background.delete(task)).catch(() => {});
  }

  authorize(owner) {
    if (this.closed || !this.authorized(owner)) throw new Error('Fleet is disabled or this controller is no longer allowed.');
  }

  schedule() {
    if (this.closed || (this.timer && !this.idleSweep)) return;
    const pending = [...this.jobs.values()].some(j => !DONE.has(j.status));
    if (!pending && (this.timer || !this.jobs.size)) return;
    // The first reservation after an idle period must replace the hourly
    // cleanup timer. Its submitter might disconnect before the next status.
    clearTimeout(this.timer);
    this.idleSweep = !pending;
    this.timer = setTimeout(async () => {
      this.timer = null;
      try {
        await this.lock(async () => {
          for (const job of this.jobs.values()) await this.refresh(job);
          if ((this.lastClean ?? 0) + 3600_000 <= Date.now()) await this.clean();
        });
      } catch { /* Leave receipts intact; retry on the next sweep. */ }
      this.schedule();
    }, pending ? 3000 : 3600_000);
    this.timer.unref?.();
  }

  async clean() {
    this.lastClean = Date.now();
    for (const job of this.jobs.values()) {
      if (!DONE.has(job.status) || job.status === 'lost' || job.task.kind === 'agent' && job.threadId) continue;
      if (!job.cleaned) await this.cleanupWorkspace(job);
      if (!job.cleaned || !(job.finishedAt < Date.now() - RETENTION)) continue;
      await fs.rm(this.dir(job), { recursive: true, force: true });
      this.jobs.delete(job.id);
    }
  }

  async cleanupWorkspace(job) {
    // Never remove a linked agent workspace: it can contain unfinished edits.
    if (job.task.kind === 'agent' && job.threadId) return;
    const dir = this.checkout(job);
    try {
      if (await fs.lstat(dir).catch(e => { if (e.code !== 'ENOENT') throw e; })) {
        if (job.task.folder) await removeFleetFolder(dir);
        else await removeFleetWorkspace(job.repo, dir);
      }
      await fs.rm(this.file(job), { force: true });
      job.cleaned = true;
      await this.save(job);
    } catch {
      // The worker may have lost its Git repository. Retry only through the
      // verified worktree removal path, never recursively delete an unknown tree.
    }
  }

  async finish(job, state) {
    if (DONE.has(job.status)) return;
    if (job.task.kind === 'agent') this.agentJobs.close(job);
    Object.assign(job, {
      status: state.status, error: state.error, exitCode: state.exitCode ?? null,
      startedAt: state.startedAt ?? job.startedAt, finishedAt: state.finishedAt || Date.now(),
      outputs: state.outputs,
    });
    delete job.task.command;
    delete job.task.argv;
    await this.save(job);
    if (state.status !== 'lost') this.track(this.cleanupWorkspace(job));
  }

  async collectAgent(job) {
    let result;
    try {
      result = await saveAgentPatch(this.dir(job), this.checkout(job), job.task.treeOid, job.startedAt);
    } catch (error) {
      result = { status: 'failed', error: 'Could not return agent edits. The workspace remains on the host. ' + error.message };
    }
    await this.lock(() => this.finish(job, job.cancelRequested ? { status: 'cancelled' } : result));
  }

  async refresh(job) {
    if (job.status === 'reserved' && (job.expires < Date.now() || !this.authorized(job.owner))) {
      await this.finish(job, { status: 'cancelled', error: 'The offer expired before launch.' });
    } else if (job.status === 'running') {
      if (job.task.kind === 'agent') {
        if (!job.threadId && job.expires < Date.now()) {
          // A claimed checkout may already contain edits even if the host
          // crashed before it could persist the new thread id.
          await this.finish(job, { status: job.claim ? 'lost' : 'cancelled', error: 'No agent launch receipt.' });
        } else if (job.threadId && !this.collecting?.has(job.id) && this.agentState) {
          const state = await this.agentState(job.threadId);
          const elapsed = Date.now() - job.startedAt;
          if (state === 'running') {
            if (job.cancelRequested && this.stopAgent) await this.stopAgent({ threadId: job.threadId, reason: 'Fleet job cancelled.' });
          } else if (state === 'error' || job.cancelRequested) {
            await this.finish(job, job.cancelRequested ? { status: 'cancelled' } :
              { status: 'failed', error: 'The agent stopped with an error. Its workspace remains on the host.' });
          } else if (state === 'done' || (state === 'idle' && elapsed > 30_000)) {
            this.collecting ??= new Set();
            this.collecting.add(job.id);
            this.track(this.collectAgent(job).finally(() => this.collecting.delete(job.id)));
          } else if (elapsed > 60_000) {
            await this.finish(job, { status: 'lost', error: 'Agent thread unavailable. Its workspace remains on the host.' });
          }
        }
      } else {
        const state = await fleetProcessStatus(this.processDir(job));
        if (DONE.has(state?.status)) await this.finish(job, state);
      }
    }
  }

  async capacity() {
    const [measured, active] = await Promise.all([this.sample(), this.activeThreads?.()]);
    return applyReservations(measured, [...this.jobs.values()].filter(j => !DONE.has(j.status)).map(j => j.task), active);
  }

  async reserve(owner, request, repo) {
    const { id, bytes, hash } = request;
    const prior = this.jobs.get(id);
    if (prior) {
      if (prior.owner !== owner || prior.hash !== hash || prior.repo !== repo.root) throw new Error('Conflicting job id.');
      return { ok: true, job: result(prior) };
    }
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_SNAPSHOT || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error('Invalid input descriptor.');
    }
    const task = normalizeTask(request.task);
    const capacity = await this.capacity();
    this.authorize(owner);
    const reason = unavailable(capacity, task.needs, task.toolchains);
    if (reason) return { ok: false, declined: true, error: reason };
    if (task.kind === 'check' && !this.cli?.()) return { ok: false, declined: true, error: 'Update the worker CLI to run checks.' };
    const job = {
      owner, id, task, bytes, hash, status: 'reserved', offset: 0, repo: repo.root, projectId: repo.projectId,
      expires: Date.now() + OFFER_TTL, createdAt: Date.now(),
    };
    await fs.mkdir(this.dir(job), { mode: 0o700 });
    await this.save(job);
    this.jobs.set(id, job);
    this.schedule();
    return { ok: true, job: result(job) };
  }

  async upload(job, { data, offset }) {
    if (job.status !== 'reserved' || offset !== job.offset || typeof data !== 'string' || data.length > CHUNK_BYTES * 2) {
      throw new Error('The upload offset or job state has changed.');
    }
    const buffer = Buffer.from(data, 'base64');
    if (!buffer.length || buffer.length > CHUNK_BYTES || job.offset + buffer.length > job.bytes ||
        buffer.toString('base64') !== data) throw new Error('Invalid snapshot chunk.');
    // A crash between file and receipt writes just overwrites this slice.
    const file = await fs.open(this.file(job), offset ? 'r+' : 'w', 0o600);
    try {
      let written = 0;
      while (written < buffer.length) {
        const result = await file.write(buffer, written, buffer.length - written, offset + written);
        if (!result.bytesWritten) throw new Error('Could not store snapshot chunk.');
        written += result.bytesWritten;
      }
      await file.truncate(offset + buffer.length);
    } finally { await file.close(); }
    job.offset += buffer.length;
    job.expires = Date.now() + OFFER_TTL;
    await this.save(job);
  }

  async prepare(job) {
    try {
      this.authorize(job.owner);
      const input = await fs.readFile(this.file(job));
      if (input.length !== job.bytes || digest(input) !== job.hash) throw new Error('Snapshot checksum mismatch.');
      const snapshot = JSON.parse(input);
      const task = job.task;
      job.baseOid = snapshot.baseOid;
      if (snapshot.treeOid !== task.treeOid) throw new Error('Wrong workspace tree.');
      const restored = task.folder
        ? await restoreFleetFolder(this.checkout(job), snapshot)
        : await restoreFleetSnapshot(job.repo, this.checkout(job), snapshot);
      if (restored.treeOid !== task.treeOid) throw new Error('Restored tree did not match.');
      const cwd = await checkedCwd(restored.root, task.cwd);
      await fs.rm(this.file(job), { force: true });
      // Cancellation or revocation during a slow Git fetch must win.
      await this.lock(async () => {
        this.authorize(job.owner);
        if (job.cancelRequested) return this.finish(job, { status: 'cancelled' });
        if (task.kind !== 'agent') {
          const cli = this.cli?.();
          const targets = task.targets.flatMap(target => ['--target', target]);
          const env = { ...cli?.env, DURANGO_FLEET_BASE_ROOT: job.repo };
          const options = { cwd, timeoutMs: task.timeoutMs, outputs: task.outputs };
          if (task.kind === 'check') {
            if (!cli) throw new Error('The worker CLI is unavailable.');
            options.argv = [...cli.argv, 'job', 'worker', ...targets];
            options.env = { ...env, DURANGO_FLEET_CHECK: task.command };
          } else {
            if (task.argv.length) options.argv = task.argv;
            else options.command = task.command;
            if (task.hydrate && cli) options.prepare = { argv: [...cli.argv, 'job', 'worker', '--deps', ...targets], env };
          }
          const state = await startFleetProcess(this.processDir(job), options);
          if (DONE.has(state.status)) return this.finish(job, state);
        }
        job.startedAt = Date.now();
        job.status = 'running';
        job.expires = Date.now() + OFFER_TTL;
        await this.save(job);
      });
    } catch (error) {
      await this.lock(async () => {
        const receipt = await fleetProcessStatus(this.processDir(job)).catch(() => null);
        if (receipt && !DONE.has(receipt.status)) {
          job.status = 'running';
          await this.save(job);
        } else {
          await this.finish(job, receipt ?? { status: job.cancelRequested ? 'cancelled' : 'failed', error: error.message });
        }
      });
    }
  }

  async request(owner, request, localPanel = false) {
    try {
      await this.ready;
      const check = () => {
        if (localPanel && !this.closed && ['cancel', 'logs'].includes(request.op)) return;
        this.authorize(owner);
      };
      check();
      if (request.op === 'capacity') return { ok: true, capacity: await this.capacity() };
      const id = validateId(request.id);
      if (request.op === 'reserve') normalizeTask(request.task);
      const repo = request.op === 'reserve' ? await this.resolveRepo(owner, request) : null;
      return await this.lock(async () => {
        check();
        if (request.op === 'reserve') return this.reserve(owner, request, repo);
        const job = this.jobs.get(id);
        if (!job || job.owner !== owner) return { ok: false, missing: true, error: 'Unknown job.' };
        await this.refresh(job);
        switch (request.op) {
          case 'upload':
            await this.upload(job, request);
            break;
          case 'start':
            if (job.status === 'reserved') {
              if (job.offset !== job.bytes) throw new Error('Incomplete snapshot.');
              job.status = 'preparing';
              await this.save(job);
              this.track(this.prepare(job));
            }
            break;
          case 'cancel':
            if (job.status === 'reserved') await this.finish(job, { status: 'cancelled' });
            else if (job.status === 'preparing') job.cancelRequested = true;
            else if (job.status === 'running' && job.task.kind !== 'agent') {
              const state = await cancelFleetProcess(this.processDir(job));
              if (DONE.has(state?.status)) await this.finish(job, state);
            } else if (job.status === 'running') {
              if (!job.claim) await this.finish(job, { status: 'cancelled' });
              else {
                job.cancelRequested = true;
                await this.save(job);
                if (job.threadId && this.stopAgent) await this.stopAgent({ threadId: job.threadId, reason: 'Fleet job cancelled.' });
              }
            }
            break;
          case 'received':
            if (DONE.has(job.status)) {
              job.delivered = true;
              await this.save(job);
            }
            break;
          case 'logs':
            if (PREPARING.has(job.status) || !job.startedAt || job.task.kind === 'agent') {
              return request.raw ? { ok: true, data: '', next: request.offset ?? 0 } : { ok: true, text: '', next: request.offset ?? 0 };
            }
            return { ok: true, ...await readFleetLog(this.processDir(job), request.offset ?? 0, request.limit, request.raw) };
          case 'output':
            if (job.status !== 'succeeded') throw new Error('Outputs are not ready.');
            return { ok: true, ...await readFleetOutput(this.processDir(job), request.path, request.offset ?? 0, CHUNK_BYTES) };
          case 'agentResult':
          case 'agentInput':
            return this.agentJobs.respond(job, request);
          case 'status':
            return { ok: true, job: result(job), agentRequest: job.task.allowJobs ? this.agentJobs.next(job) : undefined };
          default: throw new Error('Unsupported worker action.');
        }
        return { ok: true, job: result(job) };
      });
    } catch (error) {
      return failure(error);
    }
  }

  async linkAgent(id, token, threadId) {
    return this.lock(async () => {
      const job = this.jobs.get(id);
      if (!job || job.claim !== token || !threadId || job.threadId) return;
      job.threadId = threadId;
      job.startedAt = Date.now();
      await this.save(job);
      if (job.cancelRequested) await this.stopAgent?.({ threadId, reason: 'Fleet job cancelled.' });
    });
  }

  async claimAgent(owner, id, projectId, token) {
    await this.ready;
    return this.lock(async () => {
      this.authorize(owner);
      const job = this.jobs.get(validateId(id));
      if (!job || job.owner !== owner || job.task.kind !== 'agent' || job.status !== 'running' ||
          job.projectId !== projectId || job.claim || job.expires < Date.now()) throw new Error('Fleet agent workspace unavailable.');
      job.claim = token;
      job.expires = Date.now() + OFFER_TTL;
      await this.save(job);
      return this.checkout(job);
    });
  }
}
