// Opt in for a local Performance trace. No content, file names or run ids
// enter the timeline. Keep the timeline bounded on a long-lived renderer.
const enabled = (() => {
  try { return globalThis.localStorage?.getItem('durango.performance') === '1'; }
  catch { return false; }
})();
const starts = new Map<string, number>();
export const perfStart = () => enabled ? performance.now() : -1;
export function measureDesktop(stage: 'hydrated' | 'preflight' | 'first-text' | 'group-runs' | 'find', start: number) {
  if (!enabled || start < 0) return;
  const name = 'durango.' + stage;
  if (performance.getEntriesByName(name, 'measure').length >= 100) performance.clearMeasures(name);
  performance.measure(name, { start });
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
