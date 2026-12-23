import { useEffect, useRef } from 'react';
import { type Thread, useOrionStore } from '../store';
import { defaultNotificationSettings, isAgentsPanelVisible } from '../store/defaults';
import { pendingUserActions } from './threadLists';

// Tells the user an agent is waiting on them while they look elsewhere: a
// desktop notification per request, and the number of waiting threads on the
// Dock icon.

/** Requests older than this were already waiting before this window opened. */
const FRESH_MS = 10 * 60 * 1000;

/** Threads that started waiting (or asked again) since `previous`. */
export const newlyWaitingThreads = (
  previous: ReadonlyMap<string, number>,
  current: ReadonlyMap<string, number>,
  now = Date.now()
): string[] =>
  [...current]
    .filter(([id, since]) => since > (previous.get(id) ?? Number.NEGATIVE_INFINITY) && now - since < FRESH_MS)
    .map(([id]) => id);

const plainLine = (text: string) => {
  const line = text.replace(/[*_`#]+/g, '').replace(/\s+/g, ' ').trim();
  return line.length > 180 ? `${line.slice(0, 179)}…` : line;
};

/** What a waiting thread asks, in one line. Empty when it can't be read (a thread on another machine). */
const pendingRequestText = async (threads: Thread[], thread: Thread): Promise<string> => {
  const action = pendingUserActions(threads, thread.id).at(-1);
  if (action) return plainLine(action.action);
  if (thread.remote) return '';
  const [codex, claude] = await Promise.all([
    window.orion?.getCodexQuestions?.(thread.id),
    window.orion?.getClaudeQuestions?.(thread.id),
  ]);
  const request = [...(codex ?? []), ...(claude ?? [])].find((candidate) => candidate.threadId === thread.id);
  if (!request) return '';
  return plainLine(request.approval ? `Allow? ${request.approval.title}` : (request.questions[0]?.question ?? ''));
};

const notifyWaitingThread = async (threadId: string) => {
  const state = useOrionStore.getState();
  const settings = { ...defaultNotificationSettings, ...state.notificationSettings };
  if (!settings.needsYou) return;
  if (document.hasFocus() && isAgentsPanelVisible(state) && state.paneThreadIds.includes(threadId)) return;
  if (typeof Notification === 'undefined' || Notification.permission === 'denied') return;
  const thread = state.threads.find((candidate) => candidate.id === threadId);
  if (!thread) return;
  const request = await pendingRequestText(state.threads, thread).catch(() => '');
  const title = thread.title?.trim() || 'Agent thread';
  const notification = new Notification('An agent needs you', {
    body: request ? `${title}\n${request}` : title,
    silent: !settings.sound,
    tag: `thread-needs-you-${threadId}`,
  });
  notification.onclick = () => {
    window.orion?.focusWindow?.().catch(() => {});
    const store = useOrionStore.getState();
    store.setActiveTab('agents');
    store.selectThread(threadId);
  };
};

/** `waiting`: each thread that needs the user, with when it started waiting. */
export const useAttentionAlerts = (waiting: ReadonlyMap<string, number>, badge: boolean) => {
  const previousRef = useRef<ReadonlyMap<string, number>>(new Map());
  useEffect(() => {
    const started = newlyWaitingThreads(previousRef.current, waiting);
    previousRef.current = waiting;
    for (const threadId of started) void notifyWaitingThread(threadId);
  }, [waiting]);
  const count = badge ? waiting.size : 0;
  useEffect(() => {
    void window.orion?.setBadgeCount?.(count).catch(() => {});
  }, [count]);
};
