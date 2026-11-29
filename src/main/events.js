import { BrowserWindow } from 'electron';
import { redactSecrets } from './secret-requests.js';

// Taps on agent turn events, so main-process consumers (remote control) can
// follow runs without a renderer in the loop. Listener errors never break the
// renderer path.
const agentEventListeners = new Set();

// Work-log activities registered at turn start (e.g. uncollected background
// subagent reports). Flushed right after the run's `started` event (or before
// its first output/terminal event if a path emits no `started`) so web/remote
// controllers always see `started` first and secret redaction always applies.
const pendingRunInitialActivities = new Map(); // runId -> { threadId, activities }
const MAX_PENDING_INITIAL_ACTIVITIES = 256;

export const registerRunInitialActivities = (runId, threadId, activities) => {
  if (typeof runId !== 'string' || !runId || !Array.isArray(activities) || activities.length === 0) return;
  pendingRunInitialActivities.delete(runId);
  pendingRunInitialActivities.set(runId, { threadId, activities: [...activities] });
  while (pendingRunInitialActivities.size > MAX_PENDING_INITIAL_ACTIVITIES) {
    pendingRunInitialActivities.delete(pendingRunInitialActivities.keys().next().value);
  }
};

export const clearRunInitialActivities = (runId) => {
  if (typeof runId === 'string' && runId) pendingRunInitialActivities.delete(runId);
};

export const flushRunInitialActivities = (webContents, runId) => {
  if (typeof runId !== 'string' || !runId) return;
  const entry = pendingRunInitialActivities.get(runId);
  if (!entry) return;
  pendingRunInitialActivities.delete(runId);
  for (const activity of entry.activities) {
    emitAgentEvent(webContents, {
      runId,
      threadId: entry.threadId,
      type: 'activity',
      activity,
    });
  }
};

export const addAgentEventListener = (listener) => {
  agentEventListeners.add(listener);
  return () => agentEventListeners.delete(listener);
};

const notifyAgentEventListeners = (event) => {
  for (const listener of agentEventListeners) {
    try {
      listener(event);
    } catch (error) {
      console.error('agent event listener error', error);
    }
  }
};

const PRE_FLUSH_EVENT_TYPES = new Set(['done', 'error']);

// Secret values the user saved through request_secret (secret-requests.js)
// are scrubbed here, before any event reaches the renderer (which saves the
// thread) or remote control.
export const emitAgentEvent = (webContents, rawEvent) => {
  const runId = typeof rawEvent?.runId === 'string' ? rawEvent.runId : null;
  if (runId && PRE_FLUSH_EVENT_TYPES.has(rawEvent?.type) && pendingRunInitialActivities.has(runId)) {
    flushRunInitialActivities(webContents, runId);
  }
  const event = redactSecrets(rawEvent);
  if (!webContents.isDestroyed()) {
    webContents.send('agent:turnEvent', event);
  }
  notifyAgentEventListeners(event);
  if (runId && event?.type === 'started' && pendingRunInitialActivities.has(runId)) {
    flushRunInitialActivities(webContents, runId);
  }
};

export const sendToAllWindows = (channel, rawPayload) => {
  const payload = channel === 'agent:turnEvent' ? redactSecrets(rawPayload) : rawPayload;
  let delivered = 0;
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send(channel, payload);
      delivered += 1;
    }
  }
  if (channel === 'agent:turnEvent') notifyAgentEventListeners(payload);
  return delivered;
};
