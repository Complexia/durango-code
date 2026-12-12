import { monitorEventLoopDelay } from 'node:perf_hooks';

export const boundedInteger = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback;
};

export function monitorDesktop() {
  if (process.env.DURANGO_PERF !== '1') return;
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  setInterval(() => {
    console.info('[durango.performance]', {
      rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
      loopP99Ms: Math.round(lag.percentile(99) / 1e6),
      loopMaxMs: Math.round(lag.max / 1e6),
    });
    lag.reset();
  }, 30_000).unref();
}
