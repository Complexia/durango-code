import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { GiB } from './policy.js';

const run = promisify(execFile);
const probe = async (command, args) => {
  try {
    return (await run(command, args, { timeout: 2400, maxBuffer: 65536, windowsHide: true })).stdout.trim();
  } catch {
    return '';
  }
};

async function memory() {
  if (process.platform === 'linux') {
    const text = await fs.readFile('/proc/meminfo', 'utf8').catch(() => '');
    const available = Number(text.match(/^MemAvailable:\s+(\d+)/m)?.[1]);
    if (available) return available * 1024;
  }
  if (process.platform === 'darwin') {
    const text = await probe('/usr/bin/vm_stat', []);
    const size = Number(text.match(/page size of (\d+)/)?.[1]);
    const reclaimable = [...text.matchAll(/^Pages (?:free|inactive|speculative):\s+(\d+)/gm)]
      .reduce((sum, m) => sum + Number(m[1]), 0);
    if (size && reclaimable) return size * reclaimable;
  }
  return os.freemem();
}

async function onBattery() {
  if (process.platform === 'darwin') return (await probe('/usr/bin/pmset', ['-g', 'batt'])).includes('Battery Power');
  if (process.platform === 'linux') {
    const base = '/sys/class/power_supply';
    for (const name of await fs.readdir(base).catch(() => [])) {
      if ((await fs.readFile(path.join(base, name, 'status'), 'utf8').catch(() => '')).trim() === 'Discharging') return true;
    }
  }
  if (process.platform === 'win32') {
    return (await probe('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-CimInstance Win32_Battery).BatteryStatus -contains 1'])) === 'True';
  }
  return false;
}

async function gpuNames() {
  if (process.platform === 'darwin' && process.arch === 'arm64') return ['Apple Silicon (Metal, MPS)'];
  const names = (await probe('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'])).split('\n').filter(Boolean);
  if (process.platform === 'linux') {
    for (const entry of await fs.readdir('/dev/dri').catch(() => [])) {
      if (!/^renderD\d+$/.test(entry)) continue;
      const vendor = (await fs.readFile('/sys/class/drm/' + entry + '/device/vendor', 'utf8').catch(() => '')).trim();
      if (vendor === '0x1002') names.push('AMD');
      if (vendor === '0x8086') names.push('Intel');
    }
  }
  return names.slice(0, 16);
}

function sample() {
  let idle = 0;
  let total = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    total += Object.values(times).reduce((sum, n) => sum + n, 0);
  }
  return { idle, total };
}

async function checkSlots() {
  try {
    const entries = JSON.parse(await fs.readFile(path.join(os.homedir(), '.durango/check-slots.json'), 'utf8'));
    return entries.filter(({ pid }) => {
      if (!Number.isInteger(pid) || pid < 1) return false;
      try { process.kill(pid, 0); return true; } catch { return false; }
    }).length;
  } catch {
    return 0;
  }
}

// There is no idle poll. Coalesce concurrent requests, caching only measurements,
// never the live reservations used to admit a job.
export function createSampler(directory, battery = onBattery) {
  let prior;
  let measured;
  let expires = 0;
  let tools;
  let toolsExpire = 0;
  return () => {
    const now = Date.now();
    if (measured && now < expires) return measured;
    expires = now + 2000;
    if (!tools || now > toolsExpire) {
      toolsExpire = now + 120_000;
      tools = Promise.all([gpuNames(), ...['bun', 'node', 'rustc'].map(name => probe(name, ['--version']))]);
    }
    measured = (async () => {
      if (!prior || now - prior.at > 10_000) {
        prior = { ...sample(), at: now };
        await delay(120);
      }
      const cpu = sample();
      const cores = os.availableParallelism();
      const idle = (cpu.idle - prior.idle) / Math.max(1, cpu.total - prior.total);
      prior = { ...cpu, at: Date.now() };
      const totalBytes = Math.min(os.totalmem(), process.constrainedMemory?.() || Infinity);
      const [available, disk, isOnBattery, [gpus, bun, node, rustc], cliSlots] = await Promise.all([
        memory(), fs.statfs(directory), battery(), tools, checkSlots(),
      ]);
      const configured = Number(process.env.DURANGO_MAX_HEAVY_CHECKS);
      const slots = Number.isSafeInteger(configured) && configured > 0 ? configured :
        Math.max(1, Math.min(4, Math.floor(totalBytes / (12 * GiB)), Math.floor(cores / 4)));
      return {
        platform: process.platform, arch: process.arch, cores, idleCores: Math.min(cores, Math.max(0, idle * cores)),
        totalBytes, availableBytes: Math.min(available, totalBytes, process.platform === 'linux' ? process.availableMemory?.() || Infinity : Infinity),
        diskBytes: disk.bavail * disk.bsize, onBattery: Boolean(isOnBattery),
        slots, cliSlots, gpus, toolchains: { bun, node, rustc }, measuredAt: Date.now(),
      };
    })();
    return measured;
  };
}

export function applyReservations(measured, reservations, activeThreads = 0) {
  const reserved = reservations.reduce((n, r) => n + r.needs.memoryBytes, 0);
  const cores = reservations.reduce((n, r) => n + r.needs.cpu, 0);
  // A dispatched check also takes a native CLI slot. Count it only once.
  const checks = reservations.filter(r => r.kind === 'check').length;
  const used = reservations.length + Math.max(0, measured.cliSlots - checks);
  return {
    ...measured, activeThreads,
    sampleAgeMs: measured.measuredAt ? Math.max(0, Date.now() - measured.measuredAt) : 0,
    running: used, freeSlots: Math.max(0, measured.slots - used),
    freeCores: Math.max(0, measured.cores - cores),
    availableBytes: Math.max(0, Math.min(measured.totalBytes - reserved, measured.availableBytes - reserved)),
    gpuBusy: reservations.some(r => r.needs.gpu),
  };
}
