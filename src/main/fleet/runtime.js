import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { FleetWorker } from './worker.js';
import { FleetController } from './controller.js';
import { fleetPanel } from './panel.js';
import { serveFleet } from './bridge.js';
import { digest, gitRootAndRepo, serialize } from './storage.js';
import { fleetPreferences, rankMachines, validateId } from './policy.js';

const failure = error => ({ ok: false, error: String(error?.message || error).slice(0, 1000) });
const off = () => new Error('Enable Fleet in Settings on both machines.');
const localOwner = 'this-device';

function sanitizeCapacity(c) {
  if (!c || !Array.isArray(c.gpus) || !c.gpus.every(g => typeof g === 'string') ||
      !['cores', 'idleCores', 'availableBytes', 'totalBytes', 'diskBytes', 'running', 'slots', 'freeSlots']
        .every(key => Number.isFinite(c[key]) && c[key] >= 0) || c.freeSlots > c.slots || c.cores < 1 ||
      !['activeThreads', 'freeCores', 'sampleAgeMs'].every(key => c[key] == null || Number.isFinite(c[key]) && c[key] >= 0) ||
      c.slots < 1 || c.totalBytes < 1 || typeof c.platform !== 'string' || typeof c.arch !== 'string') throw new Error('Invalid capacity report.');
  return {
    platform: c.platform.slice(0, 30), arch: c.arch.slice(0, 30), cores: c.cores, idleCores: c.idleCores,
    availableBytes: c.availableBytes, totalBytes: c.totalBytes, diskBytes: c.diskBytes, slots: c.slots,
    sampleAgeMs: c.sampleAgeMs || 0, freeSlots: c.freeSlots, running: c.running, freeCores: c.freeCores, activeThreads: c.activeThreads,
    onBattery: c.onBattery === true, gpus: c.gpus.slice(0, 16).map(g => g.slice(0, 128)), gpuBusy: c.gpuBusy === true,
    toolchains: Object.fromEntries(['node', 'bun', 'rustc'].map(k => [k, String(c.toolchains?.[k] || '').slice(0, 500)])),
  };
}

// Bind to the existing authenticated Remote transport. Hosts check their own
// device list at admission and immediately before process launch. No listener,
// discovery file, capacity probe, or background queue exists in off mode.
export function bindFleet(state, { getState, clientRequest, fetchModels, checkoutRemoteSource }) {
  const preferences = () => state.settings.fleet;
  const lifecycle = serialize();
  let current;
  const permitted = () => Boolean(!state.shuttingDown && state.stateLoaded && state.identity && state.currentUserId &&
    state.settings.enabled && preferences()?.enabled && (!state.accountExpiresAt || state.accountExpiresAt > Date.now()));
  const deviceOwner = device => digest(JSON.stringify([device.id, device.pairedAt]));
  const paired = owner => state.hostDevices.some(device => deviceOwner(device) === owner &&
    device.userId === state.currentUserId && !preferences().blockedDevices.includes(device.id));
  const admitted = id => id === 'local' || (Object.hasOwn(preferences().machines, id) &&
    state.remoteMachines.some(machine => machine.id === id && machine.userId === state.currentUserId));
  const allowed = owner => permitted() && (owner === localOwner || (state.settings.allowIncoming && paired(owner)));
  const projects = async () => (await state.deps.readStoreState())?.projects ?? [];
  const cache = new Map();
  const availability = new Map();
  const report = (id, online) => {
    const value = 0.9 * (availability.get(id) ?? 1) + (online ? 0.1 : 0);
    availability.set(id, value);
    return value;
  };
  const findProject = async key => {
    if (!key || typeof key !== 'string' || key.length !== 64) return null;
    const list = await projects();
    const byId = await state.deps.projectRepoIds?.(list);
    for (const project of list) {
      const repoId = byId?.get(project.path);
      if (repoId && digest('source:' + repoId) === key) return project;
    }
    for (const project of list) {
      if (!project?.path || byId?.get(project.path)) continue;
      let entry = cache.get(project.path);
      if (!entry || Date.now() - entry.at > 60_000) {
        entry = { at: Date.now(), repo: gitRootAndRepo(project.path).catch(() => null) };
        cache.set(project.path, entry);
      }
      if ((await entry.repo)?.key === key) return project;
    }
    return null;
  };

  const resolveRepo = async (owner, request) => {
    if (request.task?.folder === true && request.task.kind === 'job') return { root: null };
    if (owner === localOwner) {
      const repo = await gitRootAndRepo(request.localRoot);
      if (repo.key !== request.repoKey) throw new Error('The repository changed.');
      return repo;
    }
    const { repoKey, repoId } = request;
    let project = await findProject(repoKey);
    if (!project && repoId && digest('source:' + repoId) === repoKey && state.deps.checkoutSourceProject && allowed(owner)) {
      project = await state.deps.checkoutSourceProject({ repoId });
    }
    if (!project || !project.path) throw new Error('No matching project on this machine.');
    const repo = await gitRootAndRepo(project.path);
    if (!repo.key || repo.key !== repoKey) throw new Error('Worker repository mismatch.');
    return { ...repo, projectId: project.id };
  };

  const peer = async (owner, message) => {
    const session = current;
    if (!session || !allowed(owner)) return failure(off());
    const reply = await session.worker.request(owner, message);
    if (!reply.ok || message.op !== 'capacity') return reply;
    const match = message.repoKey ? await findProject(message.repoKey) : null;
    if (session !== current || !allowed(owner)) return failure(off());
    return { ...reply, projectId: match?.id, canClone: Boolean(state.deps.checkoutSourceProject),
      agent: Boolean(state.deps.fleetAgent), check: Boolean(state.deps.fleetCli?.()) };
  };

  async function dispatch(id, message) {
    if (!permitted() || !admitted(id)) throw new Error('This machine is no longer in Fleet.');
    if (id === 'local') return peer(localOwner, message);
    const timeout = message.op === 'reserve' ? 65 * 60_000 : message.op === 'capacity' ? 6000 : 60_000;
    return clientRequest(id, { t: 'fleet', request: message }, timeout);
  }

  async function machines(repo, kind) {
    if (!permitted()) throw off();
    const { machines: list = [], machineName } = getState();
    return Promise.all([{ id: 'local', name: machineName || 'This computer', local: true },
      ...list.filter(m => admitted(m.id))].map(async m => {
      const view = { id: m.id, name: m.name, local: !!m.local,
        preference: m.local ? preferences().local : preferences().machines[m.id] };
      if (!m.local && m.status !== 'connected') return { ...view, availability: report(m.id, false), reason: m.status === 'connecting' ? 'Connecting' : 'Offline' };
      if (!m.local && !m.features?.includes('fleet1')) return { ...view, reason: 'Update Durango Code on this machine' };
      try {
        const start = Date.now();
        const result = await dispatch(m.id, { op: 'capacity', repoKey: m.local ? undefined : repo?.key });
        if (!result.ok) throw new Error(result.error);
        const capacity = sanitizeCapacity(result.capacity);
        if (kind === 'check' && !result.check) throw new Error('Update the worker CLI to run checks.');
        return { ...view, capacity, availability: report(m.id, true), latencyMs: Date.now() - start, agent: result.agent === true,
          projectId: typeof result.projectId === 'string' ? result.projectId : undefined,
          warm: !!(m.local || result.projectId || repo?.folder), canClone: !!(result.canClone && repo?.repoId) };
      } catch (error) { return { ...view, reason: failure(error).error }; }
    }));
  }

  async function handle(input) {
    if (!current?.controller || !permitted()) throw off();
    const { controller } = current;
    if (input.threadId && (input.action === 'check' || input.action === 'run') && state.deps.readThreadsIndex) {
      const { entries } = await state.deps.readThreadsIndex();
      const entry = entries.find(row => (row.shell ?? row).id === input.threadId);
      const thread = entry?.shell ?? entry;
      if (thread && (thread.accessMode !== 'full-access' || thread.remote || thread.remoteHopDepth >= 1)) {
        if (input.action === 'check') return { ok: true, local: true };
        throw new Error('Submitting jobs requires a local Full access thread.');
      }
    }
    return controller.handle(input);
  }

  function changed() {
    const userId = permitted() ? state.currentUserId : null;
    if (current && (!userId || current.userId !== userId)) {
      const old = current;
      current = null;
      cache.clear();
      availability.clear();
      const cancelQueued = !state.shuttingDown && (!preferences()?.enabled || !state.settings.enabled);
      const closing = Promise.allSettled([old.worker.close(), old.controller?.close(cancelQueued)]);
      void lifecycle(async () => {
        await old.bridge?.close();
        await closing;
      }).catch(() => {});
    }
    if (!userId) return;
    if (current) {
      current.controller?.wake();
      if (current.autoChecks !== preferences().autoChecks) {
        current.autoChecks = preferences().autoChecks;
        void current.bridge?.update().catch(() => {});
      }
      return;
    }
    const root = state.deps.fleetDirectory || path.join(os.homedir(), '.durango', 'fleet');
    const session = { userId, autoChecks: preferences().autoChecks };
    current = session;
    const directory = path.join(root, digest(userId));
    const enabled = () => current === session && permitted();
    const after = lifecycle(() => {});
    const worker = new FleetWorker({
      directory: path.join(directory, 'worker'), authorized: owner => enabled() && allowed(owner),
      resolveRepo, sample: state.deps.fleetSample, cli: state.deps.fleetCli, activeThreads: state.deps.fleetActiveThreads,
      agentState: state.deps.fleetAgentState, stopAgent: state.deps.stopTurn, after,
    });
    session.worker = worker;
    void worker.ready.catch(error => console.error('Fleet worker could not resume:', error.message));
    if (state.deps.fleetHostOnly) return;
    const controller = new FleetController({ directory: path.join(directory, 'queue'),
      machines, dispatch, enabled, preferences, after });
    session.controller = controller;
    void lifecycle(async () => {
      await Promise.all([worker.ready, controller.ready]);
      if (!enabled()) return;
      session.bridge = await serveFleet(root, handle, preferences);
    }).catch(error => console.error('Fleet could not start:', error.message));
  }

  async function choose({ projectPath, modelId, remoteOnly, includeChanges, needs, machineId } = {}) {
    if (!current?.controller || !permitted()) throw off();
    const repo = projectPath ? await gitRootAndRepo(projectPath).catch(() => null) : null;
    const list = await machines(repo, 'agent');
    const ranked = rankMachines(list.filter(m => {
      if (m.local) return !remoteOnly;
      return (!includeChanges || m.agent) && (!projectPath || (repo?.key && (m.projectId || m.canClone)));
    }), { needs, kind: 'agent', pin: machineId });
    for (const m of ranked) {
      if (!m.local && modelId) {
        const catalog = await fetchModels({ machineId: m.id }).catch(() => null);
        if (!catalog?.ok || !catalog.models?.some(model => model.available !== false && (model.id === modelId ||
            model.slug === modelId || (!modelId.includes(':') && model.id?.endsWith(':' + modelId))))) continue;
      }
      if (!permitted() || !admitted(m.id)) throw off();
      if (remoteOnly && !m.projectId && m.canClone && repo?.repoId) {
        const checkout = await checkoutRemoteSource({ machineId: m.id, repoId: repo.repoId });
        if (!checkout?.ok || !checkout.projectId) continue;
        m.projectId = checkout.projectId;
        if (!permitted() || !admitted(m.id)) throw off();
      }
      return { ok: true, machineId: m.id, projectId: m.projectId,
        reason: m.name + ' · ' + m.capacity.freeSlots + ' free slots · ' + Math.round(m.capacity.idleCores) + ' idle CPU cores' };
    }
    if (!remoteOnly) return { ok: true, machineId: 'local', reason: 'No matching remote worker. Using this computer.' };
    throw new Error('No available Fleet member has the project, model and capacity this agent needs.');
  }

  return {
    changed,
    enabled: permitted,
    preferences: fleetPreferences,
    settle: () => lifecycle(() => {}),
    request: (device, input) => peer(deviceOwner(device), input),
    handle: input => handle(input).catch(failure),
    canDelegate: threadId => Boolean(permitted() && current?.worker.agentJobs.linked(threadId)),
    delegate: (threadId, input, signal) => permitted() && current
      ? current.worker.agentJobs.submit(threadId, input, signal).catch(failure)
      : Promise.resolve(failure(off())),
    panel: input => current?.controller && permitted()
      ? fleetPanel(current, input, owner => state.hostDevices.find(device => deviceOwner(device) === owner)?.name).catch(failure)
      : Promise.resolve(failure(off())),
    choose: input => choose(input).catch(failure),
    async prepareAgent(input, signal) {
      if (!current?.controller || !permitted()) throw off();
      return current.controller.prepareAgent(input, signal);
    },
    async claimAgent(device, id, projectId) {
      if (!current || !permitted() || !state.deps.fleetAgent) throw off();
      const token = randomUUID();
      const worker = current.worker;
      const workingDir = await worker.claimAgent(deviceOwner(device), validateId(id), projectId, token);
      return { workingDir, link: threadId => worker.linkAgent(id, token, threadId) };
    },
  };
}
