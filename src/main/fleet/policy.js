// Shared by the desktop and the headless worker. Treat all preferences and
// offers as data. Pairing never enrolls a controller's existing machines.
export const MiB = 1024 ** 2;
export const GiB = 1024 ** 3;
export const CHUNK_BYTES = 512 * 1024;
export const MAX_SNAPSHOT = 64 * MiB;
export const MAX_OUTPUT = 2 * GiB;
export const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export const ACTIVE = new Set(['queued', 'sending', 'running', 'unreachable', 'collecting']);
export const DONE = new Set(['succeeded', 'failed', 'timed_out', 'cancelled', 'lost']);
const preferences = ['normal', 'prefer', 'spare', 'manual'];

export function fleetPreferences(value) {
  const machines = Object.create(null);
  if (value?.enabled !== true) return { enabled: false, machines, blockedDevices: [], autoChecks: false };
  for (const [id, pref] of Object.entries(value.machines ?? {})) {
    if (id && id.length <= 128 && preferences.includes(pref) && id !== 'local') machines[id] = pref;
  }
  return {
    enabled: true, machines,
    trustedAgents: Array.isArray(value.trustedAgents) ? value.trustedAgents.filter(id =>
      typeof id === 'string' && Object.hasOwn(machines, id)) : [],
    blockedDevices: Array.isArray(value.blockedDevices) ? value.blockedDevices.filter(id => typeof id === 'string') : [],
    local: preferences.includes(value.local) ? value.local : 'normal',
    autoChecks: value.autoChecks !== false,
  };
}

export function validateId(id) {
  if (typeof id !== 'string' || !JOB_ID.test(id)) throw new Error('Invalid Fleet job id.');
  return id;
}

export function relativePath(value, allowRoot = false) {
  if (allowRoot && (!value || value === '.')) return '.';
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\\:\x00-\x1f]/.test(value) ||
      value.split('/').some(part => !part || part === '..' || part === '.' || /^\.git$/i.test(part))) {
    throw new Error('Use a relative path inside the workspace.');
  }
  return value;
}

function number(value, fallback, min, max, name) {
  if (value == null) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid Fleet ' + name + '.');
  return value;
}

function strings(value, limit, max, key) {
  if (!Array.isArray(value) || value.length > limit ||
      value.some(s => typeof s !== 'string' || s.includes('\0') || s.length > max)) {
    throw new Error('Invalid Fleet ' + key + '.');
  }
  return value;
}

export function normalizeNeeds(raw = {}) {
  const { platform, arch, gpu } = raw;
  if (platform && !['darwin', 'linux', 'win32'].includes(platform)) throw new Error('Unsupported operating system.');
  for (const requirement of [gpu, arch]) {
    if (requirement != null && (typeof requirement !== 'string' || requirement.length > 100)) throw new Error('Invalid hardware requirement.');
  }
  return {
    platform, arch, gpu,
    cpu: number(raw.cpu, 1, 1, 1024, 'CPU request'),
    memoryBytes: number(raw.memoryBytes, GiB, 1, 1024 * GiB, 'memory request'),
  };
}

// Pick fields one at a time. In particular a controller cannot set the worker
// executable, its environment, the checkout path, or the job's owner.
export function normalizeTask(raw) {
  const kind = raw.kind;
  if (!['check', 'job', 'agent'].includes(kind)) throw new Error('Unsupported job kind.');
  const argv = strings(raw.argv ?? [], 1024, 32768, 'arguments');
  const command = strings([raw.command ?? ''], 1, 65536, 'command')[0];
  if (kind !== 'agent' && Boolean(command.trim()) === Boolean(argv[0])) throw new Error('Specify one command or argument list.');
  const targets = strings(raw.targets ?? [], 64, 256, 'targets');
  if (kind === 'check' && (!targets.length || !command || targets.some(s => !s || s.startsWith('-')))) throw new Error('Missing check target.');
  const outputs = strings(raw.outputs ?? [], 100, 2048, 'output paths').map(value => relativePath(value));
  if (typeof raw.treeOid !== 'string' || !OID.test(raw.treeOid)) throw new Error('Missing expected workspace tree.');
  const toolchains = {};
  for (const [key, value] of Object.entries(raw.toolchains ?? {})) {
    if (!['node', 'bun', 'rustc'].includes(key) || typeof value !== 'string' || !value || value.length > 500) {
      throw new Error('Invalid toolchain requirement.');
    }
    toolchains[key] = value;
  }
  return {
    kind, argv, command, targets, outputs, toolchains,
    treeOid: raw.treeOid,
    needs: normalizeNeeds(raw.needs),
    cwd: relativePath(raw.cwd, true),
    timeoutMs: number(raw.timeoutMs, 60 * 60_000, 1000, 7 * 24 * 60 * 60_000, 'timeout'),
    label: String(raw.label ?? (kind === 'check' ? targets.join(', ') : argv[0] || 'Shell job')).slice(0, 180),
    allowJobs: kind === 'agent' && raw.allowJobs === true,
    folder: raw.folder === true && kind === 'job',
    hydrate: raw.hydrate !== false && !raw.folder,
  };
}

export function unavailable(capacity, needs = {}, toolchains = {}) {
  if (!capacity || !Number.isFinite(capacity.freeSlots)) return 'No recent capacity report';
  if (capacity.sampleAgeMs > 15000) return 'Capacity report expired';
  if (needs.platform && capacity.platform !== needs.platform) return 'Requires ' + needs.platform;
  if (needs.arch && capacity.arch !== needs.arch) return 'Requires ' + needs.arch;
  if (needs.gpu && !capacity.gpus?.some(g => needs.gpu === 'any' || g.toLowerCase().includes(needs.gpu.toLowerCase()))) {
    return 'Requires GPU ' + needs.gpu;
  }
  for (const [tool, version] of Object.entries(toolchains)) {
    if (capacity.toolchains?.[tool] !== version) return 'Requires ' + tool + ' ' + version;
  }
  if (capacity.cores < (needs.cpu || 1)) return 'Not enough CPU cores';
  if (capacity.totalBytes < (needs.memoryBytes || 0)) return 'Not enough memory';
  if (capacity.diskBytes < GiB) return 'Less than 1 GiB of storage available';
  if (capacity.freeSlots <= 0) return 'All slots reserved';
  if ((capacity.freeCores ?? capacity.cores) < (needs.cpu || 1)) return 'CPU reserved';
  if (capacity.availableBytes < (needs.memoryBytes || 0) + 512 * MiB) return 'Waiting for available memory';
  if (needs.gpu && capacity.gpuBusy) return 'GPU reserved';
  return null;
}

// Compare time-to-result rather than just free RAM. A preference can change
// placement; it can never make an incompatible machine eligible.
export function rankMachines(machines, { needs = {}, toolchains, pin, kind = 'job', bytes = 0 } = {}) {
  return machines.flatMap(machine => {
    const c = machine.capacity;
    if ((pin && machine.id !== pin) || (!pin && machine.preference === 'manual') || machine.reason ||
        unavailable(c, needs, toolchains) || (!pin && c.onBattery && !machine.local) ||
        (!pin && c.idleCores < 0.25)) return [];
    const weight = ({ prefer: 2, spare: 0.15 })[machine.preference] || 1;
    const cpu = Math.min(c.freeCores ?? c.cores, Math.max(0.25, c.idleCores));
    const memory = Math.max(0.1, Math.min(1, c.availableBytes / c.totalBytes));
    const pressure = 1 + Math.min(8, c.activeThreads || 0) * (kind === 'agent' ? 0.45 : 0.08);
    const speed = Math.sqrt(cpu * memory) * Math.sqrt(c.freeSlots / c.slots) * weight / pressure;
    const warm = machine.warm === false ? 0.6 : 1;
    const overhead = machine.local ? 0 : Math.min(60_000, bytes / 5000) + (machine.latencyMs || 0);
    const duration = machine.durationMs || 30_000;
    const cost = (duration / Math.max(0.05, speed * warm) + overhead) *
      (c.onBattery ? 1.8 : 1) * (machine.local && kind === 'agent' ? 0.8 : 1);
    return [{ ...machine, cost }];
  }).sort((a, b) => a.cost - b.cost || Number(b.local === true) - Number(a.local === true) ||
    Number(b.warm === true) - Number(a.warm === true) || (b.availability ?? 1) - (a.availability ?? 1) || a.id.localeCompare(b.id));
}
