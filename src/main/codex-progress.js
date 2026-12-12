// App-server output can arrive at terminal speed. Keep at most a bounded tail
// per live tool, and send snapshots at human speed across the Electron bridge.
const MAX_OUTPUT = 16 * 1024;
const MAX_DIFF = 64 * 1024;
const MAX_TRACKED = 64;
const text = value => typeof value === 'string' ? value : '';
const tail = value => value.length > MAX_OUTPUT ? '…\n' + value.slice(-MAX_OUTPUT) : value;
const preview = value => value.length > MAX_DIFF ? value.slice(0, MAX_DIFF) + '\n… (preview truncated)' : value;

export const codexLimitText = snapshot => {
  const windows = [snapshot?.primary, snapshot?.secondary].flatMap(window => {
    if (!Number.isFinite(window?.usedPercent)) return [];
    const minutes = window.windowDurationMins;
    const period = minutes > 0 ? (minutes % 1440 === 0 ? minutes / 1440 + 'd'
      : minutes % 60 === 0 ? minutes / 60 + 'h' : minutes + 'm') : 'Current window';
    const reset = window.resetsAt && new Date(window.resetsAt * 1000).toLocaleString();
    return [period + ' · ' + Math.max(0, 100 - window.usedPercent) + '% left' + (reset ? ' · resets ' + reset : '')];
  });
  return windows.length ? [snapshot.limitName || snapshot.limitId || 'Codex', ...windows].join('\n') : '';
};

export const createCodexProgress = emit => {
  const live = new Map();
  const dirty = new Set();
  let timer;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    for (const key of dirty) {
      const item = live.get(key);
      if (item) emit({ ...item });
    }
    dirty.clear();
  };
  const remember = item => {
    if (!item.key) return;
    if (!live.has(item.key) && live.size >= MAX_TRACKED) {
      const oldest = live.keys().next().value;
      dirty.delete(oldest);
      live.delete(oldest);
    }
    live.set(item.key, item);
  };
  const schedule = item => {
    remember(item);
    dirty.add(item.key);
    timer ??= setTimeout(flush, 120);
    timer.unref?.();
  };
  const update = (activity, completed) => {
    if (!activity.key) return activity;
    const previous = live.get(activity.key);
    if (completed) {
      dirty.delete(activity.key);
      live.delete(activity.key);
      // Final aggregate output is authoritative when available.
      if (!activity.output && previous?.output) return { ...activity, output: previous.output };
    } else if (activity.kind === 'execute' || activity.kind === 'edit' || activity.toolName) {
      remember({ ...activity });
    }
    return activity;
  };
  const notify = (method, p) => {
    switch (method) {
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta':
      case 'item/fileChange/patchUpdated':
      case 'item/commandExecution/terminalInteraction':
      case 'item/mcpToolCall/progress': {
        const item = live.get(p.itemId);
        if (!item) return false;
        if (method.endsWith('/progress')) item.output = tail(text(p.message));
        else if (method.endsWith('/patchUpdated')) {
          if (!Array.isArray(p.changes)) return false;
          item.output = preview(p.changes.map(c => text(c.path) + '\n' + text(c.diff)).join('\n'));
        } else if (method.endsWith('/terminalInteraction')) {
          // Terminal input can contain passwords. Never replay or persist it.
          item.detail = 'Interacting with terminal ' + text(p.processId);
        } else item.output = tail((item.output ?? '') + text(p.delta));
        schedule(item);
        return true;
      }
      case 'turn/diff/updated': {
        if (typeof p.diff !== 'string' || !p.turnId) return false;
        schedule({ key: 'codex-diff:' + p.turnId, type: 'tool', kind: 'edit',
          title: 'Turn changes', output: preview(p.diff) || 'No remaining changes.', status: 'done' });
        return true;
      }
      case 'hook/started':
      case 'hook/completed': {
        const run = p.run;
        if (!run?.id) return false;
        emit({ key: 'codex-hook:' + run.id, type: 'tool', kind: 'other',
          title: 'Hook · ' + text(run.eventName), detail: text(run.statusMessage).slice(0, 500),
          status: method === 'hook/started' ? 'running' : ['failed', 'blocked'].includes(run.status) ? 'error' : 'done' });
        return true;
      }
      case 'model/rerouted':
        emit({ key: 'codex-route:' + p.turnId, type: 'result', title: 'Codex switched models',
          detail: text(p.fromModel) + ' → ' + text(p.toModel) + ' · ' + text(p.reason), status: 'done' });
        return true;
      default:
        return false;
    }
  };
  return { notify, update, finish() { flush(); live.clear(); },
    dispose() { clearTimeout(timer); dirty.clear(); live.clear(); } };
};
