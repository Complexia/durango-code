import { summarizeThreadMessages, WAITING_ON_BACKGROUND_CAPTION } from './thread-shell.js';

// Shared restart-recovery helpers for both the main process (on-disk startup
// reconciliation before serving remote control or hydrating) and the renderer
// store (hydration and lazy transcript loading). Plain JS so both runtimes and
// Node test scripts can import it directly.

export const RESTART_INTERRUPTED_STATUS = 'Interrupted by app restart.';
export const RESTART_INTERRUPTED_BACKGROUND_STATUS = 'Background tasks interrupted by app restart.';
export const RESTART_INTERRUPTED_BTW_ERROR = 'Interrupted before Durango Code received the answer.';

export const isRestartInterruptedMessage = (message) =>
  Boolean(
    message &&
      message.kind === 'agent-run' &&
      (message.statusText === RESTART_INTERRUPTED_STATUS ||
        message.statusText === RESTART_INTERRUPTED_BACKGROUND_STATUS)
  );

export const restartResumePromptForMessage = (message) =>
  message?.statusText === RESTART_INTERRUPTED_BACKGROUND_STATUS
    ? 'Durango Code restarted while background tasks were running. Check the current status of any in-progress work and continue from where you left off.'
    : 'Durango Code restarted while you were running. Check the current status of your work and continue from where you left off.';

export const isResumableRestartThread = (shell) =>
  Boolean(shell && !shell.remote && !shell.parentThreadId && !shell.subagent);

export const threadNeedsRestartRecovery = (shell, summary = shell?.summary) => {
  if (!shell || shell.remote) return false;
  if (shell.status === 'running') return true;
  if (shell.goal?.status === 'active') return true;
  if (!summary || typeof summary !== 'object') return false;
  return (
    (Array.isArray(summary.runningRunStarts) && summary.runningRunStarts.length > 0) ||
    summary.lastMessage?.status === 'running' ||
    summary.lastAgentRun?.status === 'running'
  );
};

// Agent runs can't survive an app restart — the CLI processes die with the
// app — so any local thread rehydrated as 'running' is a leftover from the
// previous session.
export const restoreShellFromPreviousRun = (input) => {
  let thread = input;
  if ('epicId' in thread) {
    const { epicId: _epicId, ...rest } = thread;
    thread = rest;
  }
  if (!thread.summary) thread = { ...thread, summary: summarizeThreadMessages([]) };
  // A thread running on another machine kept running there: its mirror is
  // brought up to date from that machine (useRemoteThreadSync), not here.
  if (thread.remote) return { shell: thread, wasRunning: false, changed: false };

  let changed = false;
  const { summary } = thread;
  if (
    summary.runningRunStarts.length > 0 ||
    summary.lastMessage?.status === 'running' ||
    summary.lastAgentRun?.status === 'running'
  ) {
    changed = true;
    thread = {
      ...thread,
      summary: {
        ...summary,
        runningRunStarts: [],
        lastMessage:
          summary.lastMessage?.status === 'running'
            ? { ...summary.lastMessage, status: 'stopped' }
            : summary.lastMessage,
        lastAgentRun:
          summary.lastAgentRun?.status === 'running'
            ? { ...summary.lastAgentRun, status: 'stopped' }
            : summary.lastAgentRun,
      },
    };
  }
  if (thread.goal?.status === 'active') {
    changed = true;
    thread = {
      ...thread,
      goal: {
        ...thread.goal,
        status: 'paused',
        updatedAt: Date.now(),
      },
    };
  }
  if (thread.status !== 'running') return { shell: thread, wasRunning: false, changed };
  return { shell: { ...thread, status: 'idle' }, wasRunning: true, changed: true };
};

export const restoreTranscriptFromPreviousRun = (
  transcript,
  wasRunning,
  restartedAt,
  { resumable = true } = {}
) => {
  let result = transcript;
  const currentMessages = Array.isArray(result?.messages) ? result.messages : [];
  const stale = wasRunning || currentMessages.some((message) => message?.status === 'running');
  if (stale) {
    const lastAgentRun = wasRunning
      ? [...currentMessages].reverse().find((message) => message?.kind === 'agent-run')
      : undefined;
    const liveWaitId =
      lastAgentRun &&
      lastAgentRun.status !== 'running' &&
      lastAgentRun.statusText != null &&
      WAITING_ON_BACKGROUND_CAPTION.test(lastAgentRun.statusText)
        ? lastAgentRun.id
        : undefined;
    let changed = false;
    const messages = currentMessages.map((message) => {
      if (
        message.kind === 'claude-background-intervention' &&
        message.claudeBackgroundIntervention &&
        (message.claudeBackgroundIntervention.status === 'pending' ||
          message.claudeBackgroundIntervention.status === 'stopping')
      ) {
        changed = true;
        return {
          ...message,
          claudeBackgroundIntervention: {
            ...message.claudeBackgroundIntervention,
            status: 'settled',
            error: undefined,
          },
        };
      }
      if (message.status === 'running') {
        changed = true;
        return {
          ...message,
          status: 'stopped',
          completedAt: message.completedAt ?? restartedAt,
          statusText: RESTART_INTERRUPTED_STATUS,
          ...(resumable && message.kind === 'agent-run'
            ? { retryable: true, resumeWith: 'continue' }
            : {}),
        };
      }
      if (message.id === liveWaitId) {
        changed = true;
        return {
          ...message,
          statusText: RESTART_INTERRUPTED_BACKGROUND_STATUS,
          ...(resumable ? { retryable: true, resumeWith: 'continue' } : {}),
        };
      }
      return message;
    });
    if (changed) result = { ...result, messages };
  }
  // A /btw aside can't outlive the app either.
  if (result.btwExchanges?.some((exchange) => exchange.status === 'running')) {
    result = {
      ...result,
      btwExchanges: result.btwExchanges.map((exchange) =>
        exchange.status === 'running'
          ? { ...exchange, status: 'error', error: RESTART_INTERRUPTED_BTW_ERROR }
          : exchange
      ),
    };
  }
  return result;
};

/**
 * Reconciles a full persisted thread record (shell + transcript) from a
 * previous process on disk. Returns `{ thread, changed }`.
 */
export const reconcileInterruptedThreadRecord = (record, restartedAt = new Date().toISOString()) => {
  if (!record || typeof record !== 'object' || record.remote) {
    return { thread: record, changed: false };
  }
  const wasRunning = record.status === 'running';
  const resumable = isResumableRestartThread(record);
  const inputTranscript = {
    messages: Array.isArray(record.messages) ? record.messages : [],
    ...(Array.isArray(record.btwExchanges) ? { btwExchanges: record.btwExchanges } : {}),
  };
  const restoredTranscript = restoreTranscriptFromPreviousRun(inputTranscript, wasRunning, restartedAt, {
    resumable,
  });
  let changed = restoredTranscript !== inputTranscript;
  let next = record;
  if (wasRunning) {
    changed = true;
    next = { ...next, status: 'idle' };
  }
  if (next.goal?.status === 'active') {
    changed = true;
    next = {
      ...next,
      goal: {
        ...next.goal,
        status: 'paused',
        updatedAt: Date.now(),
      },
    };
  }
  if (restoredTranscript !== inputTranscript) {
    next = {
      ...next,
      messages: restoredTranscript.messages,
      ...(restoredTranscript.btwExchanges !== undefined
        ? { btwExchanges: restoredTranscript.btwExchanges }
        : {}),
    };
  }
  return { thread: next, changed };
};
