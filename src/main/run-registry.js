

import { spawn } from 'node:child_process';

export const activeAgentRuns = new Map(); // runId -> { child, threadId }
// Runs killed on purpose (stop / steer) — their nonzero exit must not trigger
// the "resume failed, retry fresh" fallback in agent:runTurn.
export const stoppedAgentRuns = new Set();
// Runs whose agent:runTurn handler is still in async startup (model checks,
// git snapshots) — registered synchronously at handler entry, before the run
// is stoppable via activeAgentRuns or a claude session turn. A stop/steer
// landing in that window marks the entry aborted (and reads as interrupted)
// so the startup bails instead of launching a run the renderer no longer
// tracks.
export const startingAgentRuns = new Map(); // runId -> { aborted, threadId, terminateBackground? }
// ACP/app-server processes (kimi, grok, codex goals) idle forever once their
// turn resolves, and a SIGTERM alone is not a guarantee: escalate to SIGKILL
// if the process is still alive shortly after.
export const terminatingAgentChildren = new WeakMap();
// Once finalization removes a run from activeAgentRuns, destructive thread
// teardown must still be able to find and await its provider process.
const terminatingAgentChildrenByThread = new Map();
export const pendingAgentShutdowns = new Set();
export const trackAgentShutdown = (operation) => {
  let tracked;
  tracked = Promise.resolve(operation)
    .catch(() => {})
    .then(() => pendingAgentShutdowns.delete(tracked));
  pendingAgentShutdowns.add(tracked);
  return tracked;
};

export const waitForPendingAgentShutdowns = async () => {
  while (pendingAgentShutdowns.size > 0) {
    await Promise.all([...pendingAgentShutdowns]);
  }
};

export const KILL_AGENT_FORCE_MS = 2000;
export const KILL_AGENT_FALLBACK_MS = 2000;

export const killAgentChild = (
  child,
  threadId,
  { forceDelayMs = KILL_AGENT_FORCE_MS, fallbackDelayMs = KILL_AGENT_FALLBACK_MS } = {}
) => {
  const isVirtualChild = Boolean(child && child.pid === null && child.socket);
  let trackedTermination;
  if (
    !child ||
    child.exitCode !== null ||
    child.signalCode !== null ||
    (!child.pid && !isVirtualChild)
  ) {
    trackedTermination = Promise.resolve();
  } else {
    trackedTermination = terminatingAgentChildren.get(child);
    if (!trackedTermination) {
      const termination = new Promise((resolve) => {
        let settled = false;
        let forceTimer = null;
        let fallbackTimer = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (forceTimer) clearTimeout(forceTimer);
          if (fallbackTimer) clearTimeout(fallbackTimer);
          child.removeListener?.('exit', finish);
          child.removeListener?.('close', finish);
          child.removeListener?.('error', finish);
          resolve();
        };

        // Returns false when the target process is confirmed gone (ESRCH).
        const signalTarget = (signal) => {
          if (isVirtualChild) {
            try {
              child.kill(signal);
            } catch {}
            return true;
          }
          if (process.platform === 'win32') {
            if (typeof child.pid === 'number' && child.pid > 0) {
              const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
                stdio: 'ignore',
                windowsHide: true,
              });
              killer.on('error', () => {
                try {
                  child.kill(signal);
                } catch {}
              });
              return true;
            }
            try {
              child.kill(signal);
            } catch (error) {
              if (error?.code === 'ESRCH') return false;
            }
            return true;
          }
          // On POSIX, try killing the child's process group first (succeeds
          // when spawned detached/grouped so descendants are reaped too), then
          // fall back to signaling the child directly.
          let groupSignaled = false;
          if (typeof child.pid === 'number' && child.pid > 0) {
            try {
              process.kill(-child.pid, signal);
              groupSignaled = true;
            } catch (error) {
              if (error?.code !== 'ESRCH') {
                // Fall through to direct kill if group signal failed for another reason.
              }
            }
          }
          if (groupSignaled) return true;
          try {
            const sent = child.kill(signal);
            if (sent === false && typeof child.pid === 'number' && child.pid > 0) {
              try {
                process.kill(child.pid, 0);
              } catch (probeError) {
                if (probeError?.code === 'ESRCH') return false;
              }
            }
            return true;
          } catch (error) {
            if (error?.code === 'ESRCH') return false;
            return true;
          }
        };

        child.once?.('exit', finish);
        child.once?.('close', finish);
        child.once?.('error', finish);
        // The child can exit between the initial check and listener setup.
        if (child.exitCode !== null || child.signalCode !== null) {
          finish();
          return;
        }

        forceTimer = setTimeout(() => {
          if (settled) return;
          if (child.exitCode !== null || child.signalCode !== null) {
            finish();
            return;
          }
          if (!signalTarget('SIGKILL')) {
            finish();
            return;
          }
          fallbackTimer = setTimeout(finish, fallbackDelayMs);
        }, forceDelayMs);

        if (!signalTarget('SIGTERM')) {
          finish();
        }
      });
      trackedTermination = trackAgentShutdown(termination);
      terminatingAgentChildren.set(child, trackedTermination);
    }
  }

  if (threadId) {
    let threadShutdowns = terminatingAgentChildrenByThread.get(threadId);
    if (!threadShutdowns) {
      threadShutdowns = new Set();
      terminatingAgentChildrenByThread.set(threadId, threadShutdowns);
    }
    if (!threadShutdowns.has(trackedTermination)) {
      threadShutdowns.add(trackedTermination);
      void trackedTermination.finally(() => {
        const current = terminatingAgentChildrenByThread.get(threadId);
        if (!current) return;
        current.delete(trackedTermination);
        if (current.size === 0) terminatingAgentChildrenByThread.delete(threadId);
      });
    }
  }
  return trackedTermination;
};

export const waitForAgentThreadShutdowns = async (threadId) => {
  let found = false;
  let threadShutdowns = terminatingAgentChildrenByThread.get(threadId);
  while (threadShutdowns?.size) {
    found = true;
    await Promise.all([...threadShutdowns]);
    threadShutdowns = terminatingAgentChildrenByThread.get(threadId);
  }
  return found;
};
// Runs whose terminal event is being prepared: the run has been forgotten
// (activeAgentRuns / activeTurns) but the emit still awaits git summarization.
// Lets the renderer's steer race distinguish "outcome in flight" from "no
// outcome coming" — see agent:isRunFinalizing.
export const finalizingAgentRuns = new Set();
