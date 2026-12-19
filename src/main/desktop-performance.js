import childProcess from 'node:child_process';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

export const boundedInteger = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback;
};

export const isDesktopPerfEnabled = (env = process.env) => env?.DURANGO_PERF === '1';

const round1 = (value) => Math.round(value * 10) / 10;

const percentileFromSamples = (samples, p) => {
  if (!samples.length) return 0;
  const sorted = samples.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round1(sorted[idx]);
};

const summarizeBucket = (name, bucket) => ({
  name,
  count: bucket.count,
  ...(bucket.errors ? { errors: bucket.errors } : {}),
  totalMs: round1(bucket.totalMs),
  p50Ms: percentileFromSamples(bucket.samples, 50),
  p95Ms: percentileFromSamples(bucket.samples, 95),
  maxMs: round1(bucket.maxMs),
});

const sanitizeCommandName = (file) => {
  if (typeof file !== 'string' || !file.trim()) return 'unknown';
  return path.basename(file.trim()) || 'unknown';
};

export function createDesktopPerfMonitor(options = {}) {
  const enabled = options.enabled ?? isDesktopPerfEnabled();
  const stallThresholdMs = options.stallThresholdMs ?? 50;
  const maxSamples = options.maxSamples ?? 128;
  const maxStalls = options.maxStalls ?? 64;
  const logIntervalMs = options.logIntervalMs ?? 30_000;
  const logger = options.logger ?? ((payload) => console.info('[durango.performance]', payload));
  const now = options.now ?? (() => performance.now());

  const boot = {};
  const ipcStats = new Map();
  const spawnStats = new Map();
  let recentStalls = [];
  let totalStalls = 0;
  let bootLogged = false;
  let lag = null;
  let intervalTimer = null;
  const cleanups = [];
  let ipcInstalled = false;
  let spawnInstalled = false;

  const recordBucket = (map, key, durationMs, { isError = false } = {}) => {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = { count: 0, errors: 0, totalMs: 0, maxMs: 0, samples: [], sampleCursor: 0 };
      map.set(key, bucket);
    }
    bucket.count += 1;
    if (isError) bucket.errors += 1;
    const ms = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
    bucket.totalMs += ms;
    if (ms > bucket.maxMs) bucket.maxMs = ms;
    if (bucket.samples.length < maxSamples) {
      bucket.samples.push(ms);
    } else {
      bucket.samples[bucket.sampleCursor] = ms;
      bucket.sampleCursor = (bucket.sampleCursor + 1) % maxSamples;
    }
  };

  const recordStall = (kind, name, durationMs) => {
    if (durationMs < stallThresholdMs) return;
    totalStalls += 1;
    recentStalls.push({
      ts: Date.now(),
      kind,
      name,
      durationMs: round1(durationMs),
    });
    if (recentStalls.length > maxStalls) {
      recentStalls.shift();
    }
  };

  const markBoot = (stage) => {
    if (!enabled || !stage || boot[stage] !== undefined) return;
    boot[stage] = round1(now());
  };

  const recordIpc = (channel, durationMs, opts) => {
    if (!enabled) return;
    const name = String(channel || 'unknown');
    recordBucket(ipcStats, name, durationMs, opts);
    recordStall('ipc', name, durationMs);
  };

  const recordSpawn = (command, durationMs, opts) => {
    if (!enabled) return;
    const name = sanitizeCommandName(command);
    recordBucket(spawnStats, name, durationMs, opts);
    recordStall('spawn', name, durationMs);
  };

  const instrumentIpcMain = (ipcMain) => {
    if (!enabled || ipcInstalled || !ipcMain) return;
    ipcInstalled = true;

    if (typeof ipcMain.handle === 'function') {
      const origHandle = ipcMain.handle.bind(ipcMain);
      ipcMain.handle = (channel, listener) => {
        if (typeof listener !== 'function') return origHandle(channel, listener);
        return origHandle(channel, (event, ...args) => {
          const start = now();
          try {
            const result = listener(event, ...args);
            if (result && typeof result.then === 'function') {
              return result.then(
                (value) => {
                  recordIpc(channel, now() - start);
                  return value;
                },
                (error) => {
                  recordIpc(channel, now() - start, { isError: true });
                  throw error;
                }
              );
            }
            recordIpc(channel, now() - start);
            return result;
          } catch (error) {
            recordIpc(channel, now() - start, { isError: true });
            throw error;
          }
        });
      };
      cleanups.push(() => {
        ipcMain.handle = origHandle;
        ipcInstalled = false;
      });
    }

    if (typeof ipcMain.on === 'function') {
      const origOn = ipcMain.on.bind(ipcMain);
      ipcMain.on = (channel, listener) => {
        if (typeof listener !== 'function') return origOn(channel, listener);
        return origOn(channel, (event, ...args) => {
          const start = now();
          let errored = false;
          try {
            return listener(event, ...args);
          } catch (error) {
            errored = true;
            throw error;
          } finally {
            recordIpc(channel, now() - start, { isError: errored });
          }
        });
      };
      cleanups.push(() => {
        ipcMain.on = origOn;
      });
    }
  };

  const instrumentChildProcess = (cpModule = childProcess) => {
    if (!enabled || spawnInstalled || !cpModule?.ChildProcess?.prototype?.spawn) return;
    spawnInstalled = true;
    const proto = cpModule.ChildProcess.prototype;
    const origSpawn = proto.spawn;
    proto.spawn = function instrumentedSpawn(spawnOptions) {
      const command = sanitizeCommandName(spawnOptions?.file);
      const start = now();
      let recorded = false;
      const finish = (errored = false) => {
        if (recorded) return;
        recorded = true;
        recordSpawn(command, now() - start, { isError: errored });
      };
      try {
        const result = origSpawn.call(this, spawnOptions);
        if (typeof this.once === 'function') {
          this.once('exit', (code) => finish(typeof code === 'number' && code !== 0));
          this.once('error', () => finish(true));
        } else {
          finish(false);
        }
        return result;
      } catch (error) {
        finish(true);
        throw error;
      }
    };
    cleanups.push(() => {
      proto.spawn = origSpawn;
      spawnInstalled = false;
    });
  };

  const snapshot = ({ topN = 5 } = {}) => {
    const mem = process.memoryUsage();
    const toMiB = (bytes) => Math.round(bytes / 1048576);
    const ipcEntries = Array.from(ipcStats.entries()).map(([name, bucket]) => summarizeBucket(name, bucket));
    const spawnEntries = Array.from(spawnStats.entries()).map(([name, bucket]) => summarizeBucket(name, bucket));
    const totalIpcCalls = ipcEntries.reduce((sum, entry) => sum + entry.count, 0);
    const totalSpawns = spawnEntries.reduce((sum, entry) => sum + entry.count, 0);

    return {
      rssMiB: toMiB(mem.rss),
      memory: {
        rssMiB: toMiB(mem.rss),
        heapUsedMiB: toMiB(mem.heapUsed),
        heapTotalMiB: toMiB(mem.heapTotal),
        externalMiB: toMiB(mem.external),
        arrayBuffersMiB: toMiB(mem.arrayBuffers),
      },
      loopP99Ms: lag ? Math.round(lag.percentile(99) / 1e6) : 0,
      loopMaxMs: lag ? Math.round(lag.max / 1e6) : 0,
      ...(Object.keys(boot).length ? { boot: { ...boot } } : {}),
      ipc: {
        totalCalls: totalIpcCalls,
        topByTotalMs: ipcEntries.slice().sort((a, b) => b.totalMs - a.totalMs).slice(0, topN),
        topByCount: ipcEntries.slice().sort((a, b) => b.count - a.count).slice(0, topN),
      },
      spawns: {
        totalSpawns,
        topByCount: spawnEntries.slice().sort((a, b) => b.count - a.count).slice(0, topN),
        topByTotalMs: spawnEntries.slice().sort((a, b) => b.totalMs - a.totalMs).slice(0, topN),
      },
      stalls: {
        count: totalStalls,
        recent: recentStalls.slice(-topN),
      },
    };
  };

  const resetIntervalCounters = () => {
    lag?.reset();
    ipcStats.clear();
    spawnStats.clear();
    recentStalls = [];
    totalStalls = 0;
  };

  const start = () => {
    if (!enabled || intervalTimer) return;
    lag = monitorEventLoopDelay({ resolution: 20 });
    lag.enable();
    intervalTimer = setInterval(() => {
      const data = snapshot();
      if (bootLogged) delete data.boot;
      else if (data.boot) bootLogged = true;
      logger(data);
      resetIntervalCounters();
    }, logIntervalMs);
    intervalTimer.unref?.();
  };

  const dispose = () => {
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    if (lag) {
      lag.disable();
      lag = null;
    }
    while (cleanups.length) {
      try {
        cleanups.pop()();
      } catch {}
    }
  };

  return {
    enabled,
    markBoot,
    recordIpc,
    recordSpawn,
    instrumentIpcMain,
    instrumentChildProcess,
    snapshot,
    resetIntervalCounters,
    start,
    dispose,
  };
}

const defaultMonitor = createDesktopPerfMonitor();

export function installDesktopPerfHooks({ ipcMain, childProcess: cpModule = childProcess } = {}) {
  if (!defaultMonitor.enabled) return;
  defaultMonitor.instrumentIpcMain(ipcMain);
  defaultMonitor.instrumentChildProcess(cpModule);
}

export function markMainBoot(stage) {
  defaultMonitor.markBoot(stage);
}

export function getDesktopPerfSnapshot(options) {
  return defaultMonitor.snapshot(options);
}

export function monitorDesktop() {
  defaultMonitor.start();
}
