import type { Message, Thread, ThreadRecord, ThreadSummary, ThreadTranscript } from './store/types';

export const RESTART_INTERRUPTED_STATUS: string;
export const RESTART_INTERRUPTED_BACKGROUND_STATUS: string;
export const RESTART_INTERRUPTED_BTW_ERROR: string;

export function isRestartInterruptedMessage(
  message: Pick<Message, 'kind' | 'statusText'> | null | undefined
): boolean;

export function restartResumePromptForMessage(
  message: Pick<Message, 'statusText'> | null | undefined
): string;

export function isResumableRestartThread(
  shell: Pick<Thread, 'remote' | 'parentThreadId' | 'subagent'> | null | undefined
): boolean;

export function threadNeedsRestartRecovery(
  shell: Pick<Thread, 'remote' | 'status' | 'goal' | 'summary'> | null | undefined,
  summary?: ThreadSummary | null
): boolean;

export function restoreShellFromPreviousRun(input: Thread): {
  shell: Thread;
  wasRunning: boolean;
  changed: boolean;
};

export function restoreTranscriptFromPreviousRun(
  transcript: ThreadTranscript,
  wasRunning: boolean,
  restartedAt: string,
  options?: { resumable?: boolean }
): ThreadTranscript;

export function reconcileInterruptedThreadRecord(
  record: ThreadRecord,
  restartedAt?: string
): { thread: ThreadRecord; changed: boolean };
