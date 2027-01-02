import { randomUUID } from 'node:crypto';
import { CHUNK_BYTES, MAX_SNAPSHOT, normalizeTask, validateId } from './policy.js';
import { captureFleetSnapshot } from './snapshot.js';
import { checkedCwd, digest } from './storage.js';

// There is no reverse command endpoint. While following a specifically
// trusted agent workspace the original controller polls that receipt, pulls
// a snapshot and enqueues ordinary jobs. No file paths on the controller
// or other controllers' jobs are addressable from this protocol.
export class AgentJobs {
  constructor(worker) {
    this.worker = worker;
    this.pending = new Map();
    this.captures = 0;
  }

  linked(threadId) {
    if (!threadId || this.worker.closed || !this.worker.jobs) return;
    for (const job of this.worker.jobs.values()) {
      if (job.threadId === threadId && job.task.kind === 'agent' && job.task.allowJobs &&
          job.status === 'running' && !job.cancelRequested && this.worker.authorized(job.owner)) return job;
    }
  }

  async submit(threadId, input, signal) {
    const parent = this.linked(threadId);
    if (!parent) throw new Error('This agent has no active Fleet job permission.');
    const ticket = randomUUID();
    const { action, id, offset } = input;
    const message = { ticket, action };
    let bytes;
    if (action === 'run') {
      if (input.folder || input.root !== this.worker.checkout(parent)) {
        throw new Error('A remote agent can submit jobs only from its assigned Fleet workspace.');
      }
      if (this.captures + [...this.pending.values()].filter(item => item.bytes).length >= 4) {
        throw new Error('Wait for another input transfer to finish.');
      }
      this.captures++;
      try {
        const task = normalizeTask({ ...input, kind: 'job', treeOid: parent.task.treeOid });
        await checkedCwd(input.root, task.cwd);
        const snapshot = await captureFleetSnapshot(input.root, { baseOid: parent.baseOid });
        task.treeOid = snapshot.treeOid;
        bytes = Buffer.from(JSON.stringify(snapshot));
        if (bytes.length > MAX_SNAPSHOT) throw new Error('Agent input is too large.');
        Object.assign(message, { task, bytes: bytes.length, hash: digest(bytes), machine: input.machine });
      } finally { this.captures--; }
    } else if (['logs', 'status', 'cancel'].includes(action)) {
      message.id = validateId(id);
      message.offset = offset;
    } else if (action !== 'fleet') throw new Error('Only job operations can be delegated.');
    if (this.pending.size >= 32 || this.linked(threadId) !== parent || signal?.aborted) throw new Error('Cannot submit this job now.');
    return new Promise(resolve => {
      const finish = reply => {
        this.pending.delete(ticket);
        signal?.removeEventListener('abort', stop);
        clearTimeout(timer);
        resolve(reply);
      };
      const stop = () => finish({ ok: false, error: 'The original controller did not confirm. Check its Fleet queue before retrying.', ticket });
      const timer = setTimeout(stop, 180_000);
      timer.unref?.();
      signal?.addEventListener('abort', stop, { once: true });
      this.pending.set(ticket, { parent, message, finish, bytes, stop });
    });
  }

  next(job) {
    for (const item of this.pending.values()) if (item.parent === job) return item.message;
  }

  respond(job, request) {
    const item = this.pending.get(validateId(request.ticket));
    if (!item || item.parent !== job || this.linked(job.threadId) !== job) return { ok: false, error: 'Agent request expired.' };
    if (request.op === 'agentResult') {
      item.finish(request.reply);
      return { ok: true };
    }
    const { offset } = request;
    if (!item.bytes || !Number.isSafeInteger(offset) || offset < 0 || offset >= item.bytes.length) throw new Error('Invalid agent input offset.');
    return { ok: true, data: item.bytes.subarray(offset, offset + CHUNK_BYTES).toString('base64') };
  }

  close(parent) {
    for (const item of this.pending.values()) if (!parent || item.parent === parent) item.stop();
  }
}

export function canAccept(controller, parent) {
  return controller.active() && parent?.task.kind === 'agent' && parent.task.allowJobs && !parent.cancelRequested &&
    controller.preferences().trustedAgents?.includes(parent.machineId);
}

export async function answerAgent(controller, parent, message, request) {
  const { action, ticket } = message;
  validateId(ticket);
  if (!canAccept(controller, parent)) throw new Error('Jobs from this remote agent are disabled.');
  if (action === 'fleet') return { ok: true, jobs: controller.views(parent.id), location: 'Original controller' };
  if (action !== 'run') {
    if (!['status', 'logs', 'cancel'].includes(action) || controller.jobs.get(validateId(message.id))?.parentId !== parent.id) {
      throw new Error('Unknown job in this agent workspace.');
    }
    return controller.handle({ action, id: message.id, offset: message.offset, limit: 4608 });
  }
  // Repeated polls after a lost reply must join the original job.
  const prior = controller.jobs.get(ticket);
  if (prior) {
    if (prior.parentId !== parent.id) throw new Error('Conflicting job ticket.');
    return controller.handle({ action: 'status', id: ticket });
  }
  const { bytes, hash, machine } = message;
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_SNAPSHOT ||
      typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) ||
      (machine != null && (typeof machine !== 'string' || machine.length > 128)) ||
      message.task?.kind !== 'job' || message.task.folder || message.task.allowJobs) throw new Error('Invalid agent job.');
  const task = normalizeTask(message.task);
  const input = Buffer.allocUnsafe(bytes);
  for (let offset = 0; offset < bytes; offset += CHUNK_BYTES) {
    if (!canAccept(controller, parent)) throw new Error('Fleet job permission revoked.');
    const chunk = await request({ op: 'agentInput', ticket, offset });
    if (!chunk.ok || typeof chunk.data !== 'string' || chunk.data.length > CHUNK_BYTES * 2) throw new Error('Invalid agent input chunk.');
    const data = Buffer.from(chunk.data, 'base64');
    if (data.length !== Math.min(CHUNK_BYTES, bytes - offset) || data.toString('base64') !== chunk.data) {
      throw new Error('Invalid agent input length.');
    }
    data.copy(input, offset);
  }
  if (digest(input) !== hash) throw new Error('Agent input checksum mismatch.');
  const snapshot = JSON.parse(input);
  if (snapshot.treeOid !== task.treeOid || snapshot.baseOid !== parent.baseOid) throw new Error('Agent workspace changed identity.');
  return controller.submit({ ...task, machine, id: ticket, root: parent.repo.root, threadId: parent.threadId }, 'job',
    { parent, snapshot: { treeOid: task.treeOid, baseOid: parent.baseOid, hash, input } });
}
