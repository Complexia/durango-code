import { spawn } from 'node:child_process';
import readline from 'node:readline';

// No implicit fallback to the entire display if a window goes away.
export const captureArguments = ({ source, settings, excludeId }) => {
  if (settings.dictation) return ['companion', '--mic', '--dictation'];
  const match = /^(window|display):(\d+)$/.exec(source.id);
  if (!match || match[1] !== source.kind || !Number(match[2])) throw new Error('Invalid capture source.');
  const id = match[2];
  return [
    'companion',
    source.kind === 'window' ? '--window-id' : '--display-id', id,
    '--exclude-id', String(excludeId),
    ...(settings.hideFromCapture ? ['--panel-protected'] : []),
    ...(settings.screen ? ['--screen'] : []),
    ...(settings.audio ? ['--audio'] : []),
    ...(settings.mic ? ['--mic'] : []),
  ];
};

export const startMacCapture = async (
  { source, settings, signal, send },
  { resolveHelper, systemPreferences, excludeId, spawnHelper = spawn }
) => {
  const empty = { snapshot: async () => undefined };
  if (signal.aborted) return empty;
  if (settings.mic) {
    const granted = await systemPreferences.askForMediaAccess('microphone');
    if (signal.aborted) return empty;
    if (!granted) {
      send({ event: 'error', permission: 'microphone', message: 'Allow microphone access for Durango Code, or turn off the microphone.' });
      return empty;
    }
  }
  const executable = await resolveHelper();
  if (signal.aborted) return empty;
  if (!executable) {
    send({ event: 'error', message: 'The macOS capture helper is unavailable. Reinstall Durango Code.' });
    return empty;
  }
  const child = spawnHelper(executable, captureArguments({ source, settings, excludeId }), {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = readline.createInterface({ input: child.stdout });
  const pendingSnapshots = new Map();
  let nextSnapshotId = 0;
  let closed = false;
  const clearSnapshots = () => {
    for (const entry of pendingSnapshots.values()) {
      clearTimeout(entry.timer);
      entry.resolve(undefined);
    }
    pendingSnapshots.clear();
  };
  const fail = (message) => {
    closed = true;
    clearSnapshots();
    if (!signal.aborted) send({ event: 'error', message });
  };
  const timeout = setTimeout(() => fail('Capture setup timed out. Check macOS permissions and try again.'), 150_000);
  timeout.unref?.();
  const stop = () => {
    closed = true;
    clearTimeout(timeout);
    clearSnapshots();
    lines.close();
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode == null) child.kill('SIGKILL');
  };
  signal.addEventListener('abort', stop, { once: true });
  child.once('error', () => fail('Could not launch the capture helper.'));
  child.once('close', () => fail('Capture ended. Check the source and try again.'));
  child.stdin.on('error', () => {}); // EOF during a native failure
  lines.on('line', (line) => {
    if (signal.aborted) return;
    let data;
    try { data = JSON.parse(line); } catch { return; }
    if (data?.event === 'ready') clearTimeout(timeout);
    if (data?.event === 'snapshot') {
      const entry = pendingSnapshots.get(data.id);
      if (entry) {
        clearTimeout(entry.timer);
        pendingSnapshots.delete(data.id);
        entry.resolve(typeof data.jpeg === 'string' && data.jpeg ? data.jpeg : undefined);
      }
      return;
    }
    if (data?.ok === false) return fail('Update Durango Code to enable live capture.');
    if (data?.event) send(data);
  });
  return {
    finish: () => {
      if (!closed && settings.dictation) child.stdin.write('{"cmd":"finish"}\n');
    },
    snapshot: () => {
      if (!settings.screen || closed || signal.aborted || child.exitCode !== null || child.signalCode != null) {
        return Promise.resolve(undefined);
      }
      const id = ++nextSnapshotId;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingSnapshots.delete(id);
          resolve(undefined);
        }, 2_500);
        timer.unref?.();
        pendingSnapshots.set(id, { resolve, timer });
        try {
          child.stdin.write(JSON.stringify({ cmd: 'snapshot', id }) + '\n');
        } catch {
          clearTimeout(timer);
          pendingSnapshots.delete(id);
          resolve(undefined);
        }
      });
    },
  };
};
