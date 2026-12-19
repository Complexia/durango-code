// Opt in for a local Performance trace. No content, file names or run ids
// enter the timeline. Keep the timeline bounded on a long-lived renderer.
export type DesktopPerfStage =
  | 'hydrated'
  | 'preflight'
  | 'first-text'
  | 'group-runs'
  | 'find'
  | 'markdown-parse'
  | 'chunk-flush'
  | 'scroll-anchor'
  | 'save-threads'
  | 'longtask';

interface StageBucket {
  count: number;
  totalMs: number;
  maxMs: number;
  samples: number[];
  cursor: number;
  totalBytes: number;
  maxBytes: number;
}

export interface DesktopPerfStageSummary {
  count: number;
  totalMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  totalBytes?: number;
  maxBytes?: number;
}

const MAX_SAMPLES = 100;

const enabled = (() => {
  try { return globalThis.localStorage?.getItem('durango.performance') === '1'; }
  catch { return false; }
})();

const starts = new Map<string, number>();
const buckets = new Map<DesktopPerfStage, StageBucket>();

const round1 = (value: number) => Math.round(value * 10) / 10;

const percentile = (samples: number[], p: number) => {
  if (!samples.length) return 0;
  const sorted = samples.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round1(sorted[idx]);
};

const recordBucket = (stage: DesktopPerfStage, durationMs: number, bytes?: number) => {
  let bucket = buckets.get(stage);
  if (!bucket) {
    bucket = { count: 0, totalMs: 0, maxMs: 0, samples: [], cursor: 0, totalBytes: 0, maxBytes: 0 };
    buckets.set(stage, bucket);
  }
  const ms = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
  bucket.count += 1;
  bucket.totalMs += ms;
  if (ms > bucket.maxMs) bucket.maxMs = ms;
  if (bucket.samples.length < MAX_SAMPLES) {
    bucket.samples.push(ms);
  } else {
    bucket.samples[bucket.cursor] = ms;
    bucket.cursor = (bucket.cursor + 1) % MAX_SAMPLES;
  }
  if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0) {
    bucket.totalBytes += bytes;
    if (bytes > bucket.maxBytes) bucket.maxBytes = bytes;
  }
};

export const isDesktopPerfEnabled = () => enabled;

export const perfStart = () => (enabled ? performance.now() : -1);

export function recordDesktopMetric(stage: DesktopPerfStage, durationMs: number, bytes?: number) {
  if (!enabled) return;
  recordBucket(stage, durationMs, bytes);
}

export function measureDesktop(stage: DesktopPerfStage, start: number, bytes?: number) {
  if (!enabled || start < 0) return;
  const durationMs = performance.now() - start;
  recordBucket(stage, durationMs, bytes);
  const name = 'durango.' + stage;
  try {
    if (performance.getEntriesByName(name, 'measure').length >= MAX_SAMPLES) performance.clearMeasures(name);
    performance.measure(name, { start });
  } catch {}
}

export function traceDispatch(runId: string, start: number) {
  if (!enabled) return;
  measureDesktop('preflight', start);
  starts.set(runId, start);
  if (starts.size > 128) starts.delete(starts.keys().next().value!);
}

export function traceFirstText(runId: string) {
  if (!enabled) return;
  const start = starts.get(runId);
  if (start === undefined) return;
  starts.delete(runId);
  measureDesktop('first-text', start);
}

export function getDesktopPerfSummary(): Record<string, DesktopPerfStageSummary> {
  const out: Record<string, DesktopPerfStageSummary> = {};
  for (const [stage, bucket] of buckets) {
    const entry: DesktopPerfStageSummary = {
      count: bucket.count,
      totalMs: round1(bucket.totalMs),
      p50Ms: percentile(bucket.samples, 50),
      p95Ms: percentile(bucket.samples, 95),
      maxMs: round1(bucket.maxMs),
    };
    if (bucket.totalBytes > 0) {
      entry.totalBytes = bucket.totalBytes;
      entry.maxBytes = bucket.maxBytes;
    }
    out[stage] = entry;
  }
  return out;
}

export function resetDesktopPerf() {
  buckets.clear();
  starts.clear();
  if (!enabled) return;
  try {
    for (const entry of performance.getEntriesByType('measure')) {
      if (entry.name.startsWith('durango.')) performance.clearMeasures(entry.name);
    }
  } catch {}
}

if (enabled) {
  try {
    if (typeof PerformanceObserver !== 'undefined') {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          recordBucket('longtask', entry.duration);
        }
      });
      observer.observe({ entryTypes: ['longtask'] });
    }
  } catch {}
  try {
    (globalThis as unknown as { __durangoPerf?: { summary: typeof getDesktopPerfSummary; reset: typeof resetDesktopPerf } }).__durangoPerf = {
      summary: getDesktopPerfSummary,
      reset: resetDesktopPerf,
    };
  } catch {}
}
