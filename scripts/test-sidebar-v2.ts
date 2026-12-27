import assert from 'node:assert/strict';
import { startThreadHover } from '../src/app/threadHover';

// Sidebar v2 (the Threads tab): snoozed threads wake when their run ends, settled threads come
// back when they run again, and the four lists partition the threads. All
// storage is in memory; nothing touches the user's profile.
const bridge = {
  loadStore: async () => null,
  // Never answers: these checks run against a fresh, unhydrated store.
  loadThreadShells: () => new Promise(() => {}),
  saveStore: async () => true,
  getNoProjectDir: async () => '/tmp/no-project',
};
Object.assign(globalThis, {
  window: { addEventListener() {}, localStorage: { getItem: () => null }, orion: bridge },
});
const { useOrionStore, defaultSidebarV2Settings, sidebarTabFromPersisted } = await import('../src/store');
const {
  compareSidebarV2Placed,
  compareSidebarV2Recent,
  countSidebarThreadsStatus,
  filterSidebarThreads,
  formatWorkedDuration,
  mergeAttentionSince,
  pendingUserActions,
  planSidebarMove,
  sidebarDateGroup,
  sidebarThreadDateGroup,
  sidebarV2ThreadLists,
  subagentQuestionSources,
  surfaceThreadInSidebarPatch,
  threadSidebarTone,
  threadWorkedMs,
  threadsAwaitingUserAction,
  workStartedAt,
} = await import('../src/app/threadLists');
const { threadShellSignature } = await import('../src/app/threadHelpers');
const { parseThreadMentions, threadMentionToken } = await import('../src/app/promptContext');
const { adjustSplitRatios } = await import('../src/app/ThreadPane');
const { projectMonogram } = await import('../src/app/ProjectBadge');
const {
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  clampSidebarWidth,
} = await import('../src/app/sidebarResize');
const { summarizeThreadMessages } = await import('../src/thread-shell.js');

const store = useOrionStore.getState;
assert.equal(store().sidebarTab, 'threads', 'a fresh profile opens on the Threads tab');
assert.equal(store().sidebarV2Settings.settledExistingAt, undefined, 'a fresh store has not settled yet');

// The Threads | Bots tab replaced the Sidebar v2 / v3 switches in Settings →
// Experimental. A store with v3 on opens on Bots once; the saved tab wins
// after that; the old switches' values are dropped, and whether a store
// already settled is kept.
const merge = useOrionStore.persist.getOptions().merge!;
const mergedState = (persisted: Record<string, unknown>) => merge(persisted, store()) as ReturnType<typeof store>;
const mergedSidebar = (persisted: Record<string, unknown>) => mergedState(persisted).sidebarV2Settings;
const views = { ...defaultSidebarV2Settings.views, settled: true };
assert.deepEqual(mergedSidebar({}), defaultSidebarV2Settings, 'a store from before sidebar v2 gets its defaults');
assert.deepEqual(mergedSidebar({ sidebarV2Settings: { enabled: false, views } }), { views: { ...views, pinned: false } });
assert.deepEqual(mergedSidebar({ sidebarV2Settings: { enabled: false, version: 2, views } }), {
  views: { ...views, pinned: false },
});
assert.equal(
  mergedSidebar({ sidebarV2Settings: { enabled: false, views, settledExistingAt: 'then' } }).settledExistingAt,
  'then',
  'a store that settled before does not settle again'
);
assert.equal(mergedState({}).sidebarTab, 'threads');
assert.equal(mergedState({ sidebarV3Settings: { enabled: false, selectedBotId: 'b1' } }).sidebarTab, 'threads');
assert.equal(mergedState({ sidebarV3Settings: { enabled: true } }).sidebarTab, 'bots', 'Sidebar v3 on: the Bots tab');
assert.equal(
  mergedState({ sidebarTab: 'threads', sidebarV3Settings: { enabled: true } }).sidebarTab,
  'threads',
  'a saved tab wins over the old switch'
);
assert.equal(mergedState({ sidebarTab: 'bots' }).sidebarTab, 'bots', 'the last tab is kept across launches');
assert.equal(mergedState({ sidebarTab: 'nonsense' }).sidebarTab, 'threads', 'an unknown saved tab falls back to Threads');
assert.equal(sidebarTabFromPersisted(null), 'threads');
assert.equal(sidebarTabFromPersisted({ sidebarV3Settings: null }), 'threads');
assert.deepEqual(
  mergedState({ sidebarV3Settings: { enabled: true, selectedBotId: 'b1', view: 'projects' } }).sidebarV3Settings,
  { selectedBotId: 'b1', view: 'projects' },
  'the Bots tab keeps its picks and drops the old switch'
);
assert.ok(!('enabled' in mergedState({ sidebarV2Settings: { enabled: true, views } }).sidebarV2Settings));
store().setSidebarTab('bots');
assert.equal(store().sidebarTab, 'bots');
store().setSidebarTab('threads');

// The rest runs as a store that never settled.
useOrionStore.setState({ sidebarV2Settings: { ...defaultSidebarV2Settings } });
assert.deepEqual(store().sidebarV2Settings.views, defaultSidebarV2Settings.views);
assert.equal(store().sidebarV2Settings.views.pinned, false, 'the Pinned list starts off');
store().setSidebarV2Settings({ views: { ...defaultSidebarV2Settings.views, settled: true } });
assert.equal(store().sidebarV2Settings.views.settled, true);
assert.equal(store().sidebarV2Settings.views.recent, true, 'toggling one list keeps the others');

const projectId = store().addProject({ name: 'durango', path: '/tmp/durango' });
const background = store().createThread(projectId, 'Background', { select: false });
const onScreen = store().createThread(projectId, 'On screen');
const thread = (id: string) => store().threads.find((candidate) => candidate.id === id)!;

// A snoozed run that finishes off screen wakes as "finished".
store().updateThread(background, { status: 'running' });
store().updateThread(background, { snoozedAt: new Date().toISOString() });
store().updateThread(background, { status: 'done' });
assert.equal(thread(background).snoozedAt, undefined, 'finishing wakes a snoozed thread');
assert.equal(thread(background).wokeReason, 'finished');
assert.equal(threadSidebarTone(thread(background), false), 'finished');

// Opening it clears the wake marker.
store().selectThread(background);
assert.equal(thread(background).wokeReason, undefined);
assert.equal(thread(background).wokeAt, undefined);

// A failure wakes as needing attention; a stop keeps it snoozed.
store().selectThread(onScreen);
store().updateThread(background, { status: 'running', snoozedAt: new Date().toISOString() });
store().updateThread(background, { status: 'error' });
assert.equal(thread(background).wokeReason, 'attention');
assert.equal(threadSidebarTone(thread(background), false), 'attention');
store().updateThread(background, { status: 'running', snoozedAt: new Date().toISOString() });
store().updateThread(background, { status: 'idle' });
assert.ok(thread(background).snoozedAt, 'a deliberate stop does not wake a snoozed thread');

// Finishing while on screen just rejoins the list, with nothing to flag.
store().updateThread(onScreen, { status: 'running', snoozedAt: new Date().toISOString() });
store().updateThread(onScreen, { status: 'done' });
assert.equal(thread(onScreen).snoozedAt, undefined);
assert.equal(thread(onScreen).wokeReason, undefined);

// Pending input outranks everything, even while running.
assert.equal(threadSidebarTone({ ...thread(onScreen), status: 'running' }, true), 'attention');

// New work in a settled thread brings it back; a pinned one keeps its pin.
store().updateThread(onScreen, { pinnedAt: new Date().toISOString(), settledAt: new Date().toISOString() });
store().updateThread(onScreen, { status: 'running' });
assert.equal(thread(onScreen).settledAt, undefined, 'running again unsettles');
assert.ok(thread(onScreen).pinnedAt, 'unsettling keeps the pin');
store().updateThread(onScreen, { pinnedAt: undefined });

// The first-switch settle (it runs once, on the first launch with sidebar
// v2) settles the threads from before it, except pinned ones (and running or
// snoozed ones); later setting changes don't.
const old = store().createThread(projectId, 'Old', { select: false });
const pinned = store().createThread(projectId, 'Pinned', { select: false });
store().updateThread(pinned, { pinnedAt: new Date().toISOString() });
useOrionStore.setState({ sidebarV2Settings: { ...store().sidebarV2Settings, settledExistingAt: undefined } });
store().setSidebarV2Settings({});
assert.ok(store().sidebarV2Settings.settledExistingAt);
assert.ok(thread(old).settledAt, 'an existing thread is settled');
assert.equal(thread(pinned).settledAt, undefined, 'a pinned thread stays');
assert.equal(thread(onScreen).settledAt, undefined, 'a running thread stays');
assert.equal(thread(background).settledAt, undefined, 'a snoozed thread stays snoozed');
const later = store().createThread(projectId, 'Later', { select: false });
store().setSidebarV2Settings({ views: { ...store().sidebarV2Settings.views, snoozed: true } });
assert.equal(thread(later).settledAt, undefined, 'only the first switch settles');

// Lists: settled beats snoozed; children never appear. Recent has every
// thread not snoozed or settled, pinned or not; Pinned keeps settled pinned
// threads but not snoozed ones. Snoozing or settling keeps the pin.
const now = Date.now();
const base = thread(onScreen);
// Shells carry a summary of their messages (thread-shell.js), which is what
// the lists read; a test thread's messages are summarized the same way.
const make = (id: string, extra: Record<string, unknown>) => ({
  ...base,
  id,
  status: 'idle' as const,
  ...extra,
  ...(Array.isArray(extra.messages) ? { summary: summarizeThreadMessages(extra.messages as never) } : {}),
});
const at = new Date(now).toISOString();
const threads = [
  make('recent', {}),
  make('pinned', { pinnedAt: at }),
  make('snoozed', { pinnedAt: at, snoozedAt: at }),
  make('settled', { snoozedAt: at, settledAt: at }),
  make('settled-pinned', { pinnedAt: at, settledAt: at }),
  make('child', { parentThreadId: 'recent' }),
];
const lists = sidebarV2ThreadLists(threads, (candidate) => !!candidate.parentThreadId, () => 0);
assert.deepEqual(
  Object.fromEntries(Object.entries(lists).map(([view, list]) => [view, list.map((entry) => entry.id)])),
  {
    pinned: ['pinned', 'settled-pinned'],
    working: [],
    recent: ['recent', 'pinned'],
    snoozed: ['snoozed'],
    settled: ['settled', 'settled-pinned'],
  }
);
assert.ok(lists.snoozed[0].pinnedAt, 'a snoozed pinned thread stays pinned');

// Recent is newest event first: the thread you just started sits above
// threads still running from before, and another thread passes it only by
// finishing or by asking for you. Streaming doesn't reorder running threads.
const iso = (minute: number) => new Date(Date.UTC(2026, 9, 28, 0, minute)).toISOString();
const runningFrom = (id: string, minute: number) =>
  make(id, {
    status: 'running',
    createdAt: iso(minute),
    messages: [
      { id: `${id}-u`, role: 'user', content: 'go', ts: iso(minute) },
      { id: `${id}-r`, role: 'agent', kind: 'agent-run', content: '', ts: iso(minute), status: 'running', startedAt: iso(minute) },
    ],
  });
const finishedAt = (id: string, started: number, completed: number) => {
  const run = runningFrom(id, started);
  return make(id, {
    status: 'done' as const,
    createdAt: run.createdAt,
    messages: [run.messages[0], { ...run.messages[1], status: 'done', completedAt: iso(completed) }],
  });
};
const order = (list: typeof threads, attention = new Map<string, number>()) =>
  [...list].sort(compareSidebarV2Recent(attention)).map((entry) => entry.id);
const blankDraft = make('draft', { createdAt: iso(30), messages: [] });
assert.deepEqual(
  order([runningFrom('older', 10), runningFrom('old', 20), blankDraft, finishedAt('done', 0, 5)]),
  ['draft', 'old', 'older', 'done'],
  'a new thread goes on top of threads already working'
);
assert.deepEqual(
  order([runningFrom('newest', 30), finishedAt('just-finished', 10, 40), runningFrom('older', 20)]),
  ['just-finished', 'newest', 'older'],
  'finishing moves a thread above the newest one'
);
assert.deepEqual(
  order([runningFrom('newest', 30), runningFrom('asking', 10)], new Map([['asking', Date.parse(iso(35))]])),
  ['asking', 'newest'],
  'needing the user moves a thread above the newest one'
);

// The row's number is how long the thread's agents worked, summed over runs.
const runThread = make('runs', {
  messages: [
    { id: 'u1', role: 'user', content: 'hi', ts: '2026-10-28T00:00:00.000Z' },
    { id: 'r1', role: 'agent', kind: 'agent-run', content: '', ts: '2026-10-28T00:00:00.000Z', status: 'done',
      startedAt: '2026-10-28T00:00:00.000Z', completedAt: '2026-10-28T00:00:07.000Z' },
    { id: 'r2', role: 'agent', kind: 'agent-run', content: '', ts: '2026-10-28T00:10:00.000Z', status: 'running',
      startedAt: '2026-10-28T00:10:00.000Z' },
  ],
}) as typeof base;
assert.equal(threadWorkedMs(runThread, Date.parse('2026-10-28T00:10:05.000Z')), 12_000);
// Working time counts from the user's message, through turns the agent was
// re-invoked for after a background wait, but not past a turn that finished.
const waitThread = [
  { id: 'u0', role: 'user', content: 'earlier', ts: '2026-10-28T00:00:00.000Z' },
  { id: 'w0', role: 'agent', kind: 'agent-run', content: '', ts: '2026-10-28T00:00:01.000Z', status: 'done',
    statusText: 'Finished.', startedAt: '2026-10-28T00:00:01.000Z', completedAt: '2026-10-28T00:00:05.000Z' },
  { id: 'u1', role: 'user', content: 'release it', ts: '2026-10-28T00:10:00.000Z' },
  { id: 'w1', role: 'agent', kind: 'agent-run', content: '', ts: '2026-10-28T00:10:01.000Z', status: 'done',
    statusText: 'Waiting on background task: Run desktop release…', startedAt: '2026-10-28T00:10:01.000Z',
    completedAt: '2026-10-28T00:10:21.000Z' },
  { id: 'm1', role: 'system', kind: 'claude-background-intervention', content: '', ts: '2026-10-28T00:10:21.000Z' },
  { id: 'w2', role: 'agent', kind: 'agent-run', content: '', ts: '2026-10-28T00:26:00.000Z', status: 'done',
    statusText: 'Finished.', startedAt: '2026-10-28T00:26:00.000Z', completedAt: '2026-10-28T00:27:00.000Z' },
  { id: 'w3', role: 'agent', kind: 'agent-run', content: '', ts: '2026-10-28T01:00:00.000Z', status: 'running',
    startedAt: '2026-10-28T01:00:00.000Z' },
] as typeof base.messages;
const workStart = (id: string) => workStartedAt(waitThread, waitThread.find((message) => message.id === id)!);
assert.equal(workStart('w1'), Date.parse('2026-10-28T00:10:00.000Z'), 'a run counts from the user message');
assert.equal(workStart('w2'), Date.parse('2026-10-28T00:10:00.000Z'), 'the turn after a background wait too');
assert.equal(workStart('w3'), Date.parse('2026-10-28T01:00:00.000Z'), 'a wake-up after a finished turn starts afresh');
// A subagent that finishes during a turn leaves that turn "Finished.", and
// Claude Code re-invokes the model straight after to deliver its result.
const reinvokedThread = [
  { id: 'u1', role: 'user', content: 'do this end to end', ts: '2026-10-30T11:23:59.511Z' },
  { id: 'r1', role: 'agent', kind: 'agent-run', content: '', ts: '2026-10-30T11:23:59.496Z', status: 'done',
    statusText: 'Waiting on 3 background tasks: Inventory orion-next API and jobs, Survey Rust services…',
    startedAt: '2026-10-30T11:23:59.496Z', completedAt: '2026-10-30T11:24:03.799Z' },
  { id: 'r2', role: 'agent', kind: 'agent-run', content: '', ts: '2026-10-30T11:30:10.630Z', status: 'done',
    statusText: 'Finished.', startedAt: '2026-10-30T11:30:10.630Z', completedAt: '2026-10-30T11:30:38.977Z' },
  { id: 'r3', role: 'agent', kind: 'agent-run', content: '', ts: '2026-10-30T11:30:39.715Z', status: 'running',
    startedAt: '2026-10-30T11:30:39.715Z' },
] as typeof base.messages;
assert.equal(
  workStartedAt(reinvokedThread, reinvokedThread[3]),
  Date.parse('2026-10-30T11:23:59.496Z'),
  'a turn re-invoked right after one finished continues its work'
);
const slowFollowUp = [...reinvokedThread.slice(0, 3), { ...reinvokedThread[3], startedAt: '2026-10-30T11:31:30.000Z' }];
assert.equal(
  workStartedAt(slowFollowUp, slowFollowUp[3]),
  Date.parse('2026-10-30T11:23:59.496Z'),
  'also when the re-invoked turn is slow to stream its first output'
);
// A steer splits the run around the user's message; it doesn't start new work.
const steeredThread = [
  { id: 'u1', role: 'user', content: 'migrate it', ts: '2026-10-30T10:00:00.000Z' },
  { id: 's1', role: 'agent', kind: 'agent-run', content: '', ts: '2026-10-30T10:00:01.000Z', status: 'done',
    statusText: 'Steered — the agent continues below.', startedAt: '2026-10-30T10:00:01.000Z',
    completedAt: '2026-10-30T10:05:00.000Z' },
  { id: 'u2', role: 'user', content: 'use Rust', ts: '2026-10-30T10:05:00.000Z', steer: true },
  { id: 's2', role: 'agent', kind: 'agent-run', content: '', ts: '2026-10-30T10:05:00.000Z', status: 'running',
    startedAt: '2026-10-30T10:05:00.000Z' },
  { id: 'u3', role: 'user', content: 'now land it', ts: '2026-10-30T11:00:00.000Z' },
  { id: 's3', role: 'agent', kind: 'agent-run', content: '', ts: '2026-10-30T11:00:00.000Z', status: 'running',
    startedAt: '2026-10-30T11:00:00.000Z' },
] as typeof base.messages;
assert.equal(workStartedAt(steeredThread, steeredThread[3]), Date.parse('2026-10-30T10:00:00.000Z'), 'a steer keeps the timer');
assert.equal(
  workStartedAt([...steeredThread.slice(0, 2), { ...steeredThread[2], steer: undefined }, steeredThread[3]], steeredThread[3]),
  Date.parse('2026-10-30T10:00:00.000Z'),
  'an unflagged steer from an older build too'
);
assert.equal(workStartedAt(steeredThread, steeredThread[5]), Date.parse('2026-10-30T11:00:00.000Z'), 'a new prompt resets it');

assert.equal(formatWorkedDuration(7_000), '7s');
assert.equal(formatWorkedDuration(38 * 60_000), '38m');
assert.equal(formatWorkedDuration(125 * 60_000), '2h 5m');

// Actions the agent asked the user for (request_user_action) flag the thread
// the sidebar lists, a subagent's driver included, until resolved.
const action = (id: string, requestedAt: string) => ({ id, action: `Do ${id}`, requestedAt });
const actionThreads = [
  make('driver', {}),
  make('sub', { parentThreadId: 'driver', userActions: [action('ua_sub', '2026-10-28T02:00:00.000Z')] }),
  make('subsub', { parentThreadId: 'sub', userActions: [action('ua_deep', '2026-10-28T01:00:00.000Z')] }),
  make('solo', { userActions: [action('ua_a', '2026-10-28T03:00:00.000Z'), action('ua_b', '2026-10-28T00:30:00.000Z')] }),
  make('quiet', {}),
];
const awaiting = threadsAwaitingUserAction(actionThreads);
assert.deepEqual([...awaiting.keys()].sort(), ['driver', 'solo'], 'subagent actions flag their driver');
assert.equal(awaiting.get('driver'), Date.parse('2026-10-28T02:00:00.000Z'), 'newest action counts');
assert.equal(awaiting.get('solo'), Date.parse('2026-10-28T03:00:00.000Z'));
assert.deepEqual(
  pendingUserActions(actionThreads, 'driver').map((pending) => [pending.threadId, pending.id]),
  [['subsub', 'ua_deep'], ['sub', 'ua_sub']],
  'the driver shows its subagents\' actions, oldest first'
);
assert.deepEqual(pendingUserActions(actionThreads, 'quiet'), []);

// Questions of a thread's running subagents show on it too: local ones, and
// ones on another machine unless that machine lists them with their parent.
const omarchy = (threadId: string) => ({ machineId: 'm1', machineName: 'omarchy', threadId });
const questionThreads = [
  make('lead', {}),
  make('local-sub', { parentThreadId: 'lead', status: 'running', title: 'Local helper' }),
  make('local-done', { parentThreadId: 'lead', status: 'done' }),
  make('native', { parentThreadId: 'lead', status: 'running', subagent: { id: 'n1', providerId: 'claude' } }),
  make('remote-sub', { parentThreadId: 'lead', status: 'running', title: 'On omarchy', remote: omarchy('h1') }),
  make('remote-sub-sub', { parentThreadId: 'remote-sub', status: 'running', remote: omarchy('h2') }),
  make('deep-local', { parentThreadId: 'local-sub', status: 'running', title: 'Deep' }),
] as typeof actionThreads;
assert.deepEqual(
  subagentQuestionSources(questionThreads, 'lead'),
  [
    { threadId: 'local-sub', title: 'Local helper' },
    { threadId: 'remote-sub', title: 'On omarchy', remote: omarchy('h1') },
    { threadId: 'deep-local', title: 'Deep' },
  ],
  'running subagents at any depth; not finished, provider-native or rolled up there'
);
assert.deepEqual(subagentQuestionSources(questionThreads, 'local-done'), []);
const questions = new Map([['quiet', 5], ['solo', 1]]);
const merged = mergeAttentionSince(questions, awaiting);
assert.equal(merged.get('quiet'), 5);
assert.equal(merged.get('solo'), Date.parse('2026-10-28T03:00:00.000Z'), 'the later time wins');
const none = new Map<string, number>();
assert.equal(mergeAttentionSince(none, new Map()), none, 'empty sources keep their identity');
assert.equal(mergeAttentionSince(none, awaiting), awaiting);
assert.equal(threadSidebarTone(make('running', { status: 'running' }), merged.has('solo')), 'attention', 'running threads tint too');

// Monograms match T3 Code's.
assert.equal(projectMonogram('durango'), 'DO');
assert.equal(projectMonogram('futuremail'), 'FL');
assert.equal(projectMonogram('rnr-unicorns-next'), 'RN');
assert.equal(projectMonogram('app2'), 'A2');

// Sidebar drag-resize clamping.
assert.equal(
  clampSidebarWidth(400, 1200),
  400,
  'the Code explorer should accept an editor-safe drag width'
);
assert.equal(
  clampSidebarWidth(100, 1200),
  SIDEBAR_MIN_WIDTH,
  'the Code explorer must retain its usable minimum width'
);
assert.equal(
  clampSidebarWidth(900, 1200),
  SIDEBAR_MAX_WIDTH,
  'the Code explorer must stop at its normal editor-style maximum width'
);
assert.equal(
  clampSidebarWidth(600, 700),
  380,
  'the Code explorer must leave a usable editor area in a narrow window'
);

// Sidebar filtering (Needs attention + Project filter) & symmetric status badge counts.
{
  const p1 = 'proj-alpha';
  const p2 = 'proj-beta';
  const tAttention = make('t-att', { projectId: p1, pinnedAt: '2026-10-28T01:00:00.000Z' });
  const tRunning = make('t-run', { projectId: p2, status: 'running' });
  const tFailed = make('t-err', { projectId: p2, status: 'error', finishedUnseenAt: '2026-10-28T02:00:00.000Z' });
  const tIdle = make('t-idle', { projectId: p1 });
  const attMap = new Map<string, number>([['t-att', 100]]);
  const all = [tAttention, tRunning, tFailed, tIdle];

  assert.deepEqual(
    filterSidebarThreads(all, { attentionOnly: true }, attMap).map((t) => t.id),
    ['t-att', 't-err'],
    'Needs attention filter includes pending-input and unseen failed threads'
  );
  assert.deepEqual(
    filterSidebarThreads(all, { projectId: p2 }, attMap).map((t) => t.id),
    ['t-run', 't-err'],
    'Project filter scopes threads to the chosen project'
  );
  assert.deepEqual(
    filterSidebarThreads(all, { attentionOnly: true, projectId: p2 }, attMap).map((t) => t.id),
    ['t-err'],
    'Combined Needs attention + Project filter intersects both criteria'
  );

  const lists = sidebarV2ThreadLists(all, () => false, compareSidebarV2Recent(attMap));
  const statusCounts = countSidebarThreadsStatus(lists, attMap);
  assert.equal(statusCounts.attentionCount, 2, 'pinned + recent attention thread is deduplicated');
  assert.equal(statusCounts.runningCount, 1, 'running count matches active working threads');
}

// Maximize split pane collapses multi-pane split down to the chosen thread.
{
  const splitA = store().createThread(projectId, 'Split A');
  const splitB = store().createThread(projectId, 'Split B', { select: false });
  store().openThreadInSplit(splitB);
  assert.deepEqual(store().paneThreadIds, [splitA, splitB]);
  store().maximizeThreadPane(splitB);
  assert.deepEqual(store().paneThreadIds, [splitB]);
  assert.equal(store().selectedThreadId, splitB);
}

{
  const ids = Array.from({ length: 9 }, (_, i) => store().createThread(projectId, 'Grid ' + i, { select: false }));
  for (const id of ids) store().openThreadInSplit(id);
  assert.equal(store().paneThreadIds.length, 6);
  store().setSplitViewSettings({ largeGrid: true });
  for (const id of ids) store().openThreadInSplit(id);
  assert.equal(store().paneThreadIds.length, 9);
  store().setSplitViewSettings({ largeGrid: false });
  assert.equal(store().paneThreadIds.length, 9);
  store().maximizeThreadPane(ids[0]);
}

// Split pane drag-resize ratio clamping preserves pair sum and respects minRatio.
{
  const moved = adjustSplitRatios([0.5, 0.5], 0, 0.15);
  assert.ok(Math.abs(moved[0] - 0.65) < 1e-9);
  assert.ok(Math.abs(moved[1] - 0.35) < 1e-9);
  const clamped = adjustSplitRatios([0.5, 0.5], 0, 0.9, 0.18);
  assert.ok(Math.abs(clamped[0] - 0.82) < 1e-9);
  assert.ok(Math.abs(clamped[1] - 0.18) < 1e-9);
}

// Sidebar date range separators: local calendar days, monotonic with Recent & Settled sort order.
{
  const refNow = new Date(2026, 9, 30, 9, 0).getTime();
  const localMs = (day: number, hour = 12) => new Date(2026, 9, day, hour).getTime();
  const localIso = (day: number, hour = 12) => new Date(localMs(day, hour)).toISOString();

  assert.equal(sidebarDateGroup(localMs(30, 0), refNow), 'Today');
  assert.equal(sidebarDateGroup(localMs(31, 12), refNow), 'Today', 'clock-skewed future times bucket as Today');
  assert.equal(sidebarDateGroup(localMs(29, 23), refNow), 'Yesterday');
  assert.equal(sidebarDateGroup(localMs(28, 12), refNow), 'Past 7 days');
  assert.equal(sidebarDateGroup(localMs(24, 0), refNow), 'Past 7 days');
  assert.equal(sidebarDateGroup(localMs(23, 23), refNow), 'Earlier');
  assert.equal(sidebarDateGroup(Number.NaN, refNow), 'Earlier');

  const todayThread = make('dg-today', { createdAt: localIso(30, 8), messages: [] });
  const yesterdayThread = make('dg-yesterday', { createdAt: localIso(29, 15), messages: [] });
  const weekThread = make('dg-week', { createdAt: localIso(25, 10), messages: [] });
  const earlierThread = make('dg-earlier', { createdAt: localIso(10, 10), messages: [] });
  const settledYesterday = make('dg-settled', {
    createdAt: localIso(10, 10),
    settledAt: localIso(29, 18),
    messages: [],
  });

  assert.equal(sidebarThreadDateGroup('recent', todayThread, undefined, refNow), 'Today');
  assert.equal(sidebarThreadDateGroup('recent', yesterdayThread, undefined, refNow), 'Yesterday');
  assert.equal(sidebarThreadDateGroup('recent', weekThread, undefined, refNow), 'Past 7 days');
  assert.equal(sidebarThreadDateGroup('recent', earlierThread, undefined, refNow), 'Earlier');
  assert.equal(
    sidebarThreadDateGroup('recent', earlierThread, localMs(30, 8), refNow),
    'Today',
    'attention timestamp matches recent sort order so headers stay monotonic'
  );
  assert.equal(sidebarThreadDateGroup('settled', settledYesterday, undefined, refNow), 'Yesterday');
  assert.equal(sidebarThreadDateGroup('pinned', todayThread, undefined, refNow), null);
  assert.equal(sidebarThreadDateGroup('working', todayThread, undefined, refNow), null);
  assert.equal(sidebarThreadDateGroup('snoozed', todayThread, undefined, refNow), null);

  // Surfacing an older thread (e.g. from sidebar search) moves it to the top of Recent and into Today.
  const surfacedLatest = make('dg-surfaced-top', {
    createdAt: localIso(10, 10),
    surfacedAt: localIso(30, 9),
    messages: [],
  });
  assert.equal(sidebarThreadDateGroup('recent', surfacedLatest, undefined, refNow), 'Today');
  assert.deepEqual(
    order([todayThread, yesterdayThread, earlierThread, surfacedLatest]),
    ['dg-surfaced-top', 'dg-today', 'dg-yesterday', 'dg-earlier'],
    'surfacedAt brings an older thread to the top of Recent'
  );
  assert.notEqual(
    threadShellSignature(earlierThread),
    threadShellSignature({ ...earlierThread, surfacedAt: localIso(30, 9) }),
    'threadShellSignature notices surfacedAt so App re-sorts the sidebar'
  );
}

// Surfacing a settled or snoozed thread from search restores it into Recent and reports host sync keys.
{
  const surfacedNow = '2026-10-30T10:00:00.000Z';
  const settledRes = surfaceThreadInSidebarPatch({ settledAt: '2026-10-01T00:00:00.000Z' }, surfacedNow);
  assert.deepEqual(settledRes.hostKeys, ['settledAt']);
  assert.equal(settledRes.patch.settledAt, undefined);
  assert.equal(settledRes.patch.surfacedAt, surfacedNow);
  assert.equal(settledRes.patch.hiddenFromRecent, false);

  const snoozedRes = surfaceThreadInSidebarPatch({ snoozedAt: '2026-10-29T00:00:00.000Z' }, surfacedNow);
  assert.deepEqual(snoozedRes.hostKeys, ['snoozedAt']);
  assert.equal(snoozedRes.patch.snoozedAt, undefined);
  assert.equal(snoozedRes.patch.wokeAt, undefined);
  assert.equal(snoozedRes.patch.wokeReason, undefined);
  assert.equal(snoozedRes.patch.surfacedAt, surfacedNow);

  const plainRes = surfaceThreadInSidebarPatch({}, surfacedNow);
  assert.deepEqual(plainRes.hostKeys, []);
  assert.equal(plainRes.patch.surfacedAt, surfacedNow);
}

// Copied thread reference matches the @thread mention token inserted by dragging into the prompt box.
{
  const source = make('12345678-aaaa-bbbb-cccc-1234567890ab', { title: 'Sidebar Search Polish' });
  const other = make('87654321-aaaa-bbbb-cccc-1234567890ab', { title: 'Other Thread' });
  const copied = `@${threadMentionToken(source)}`;
  assert.equal(copied, '@thread:sidebar-search-polish-12345678');
  const parsed = parseThreadMentions(`Check ${copied} for context`, [source, other], other.id);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].thread.id, source.id);
}

// Dragging a thread in the sidebar puts it where it was dropped.
{
  const noon = new Date(2026, 9, 28, 12).getTime();
  const hour = 3_600_000;
  const isoAt = (ms: number) => new Date(ms).toISOString();
  const none = new Map<string, number>();
  type Row = typeof base;
  const row = (id: string, ms: number, extra: Record<string, unknown> = {}) =>
    make(id, { createdAt: isoAt(ms), messages: [], ...extra }) as Row;
  const listsOf = (rows: Row[]) => sidebarV2ThreadLists(rows, () => false, compareSidebarV2Placed(none));
  const ids = (rows: Row[], view: 'recent' | 'pinned' = 'recent') => listsOf(rows)[view].map((entry) => entry.id);
  const move = (rows: Row[], id: string, target: string, edge: 'before' | 'after', view: 'recent' | 'pinned' = 'recent') => {
    const planned = planSidebarMove(view, listsOf(rows)[view], id, { id: target, edge }, none, noon);
    if (!planned) return null;
    return rows.map((entry) => {
      const placement = planned.placements.get(entry.id);
      return placement ? { ...entry, [planned.field]: placement } : entry;
    });
  };
  const active = (rows: Row[], id: string, ms: number) =>
    rows.map((entry) => (entry.id === id ? { ...entry, createdAt: isoAt(ms) } : entry));
  const group = (rows: Row[], id: string, at = noon) =>
    sidebarThreadDateGroup('recent', rows.find((entry) => entry.id === id)!, undefined, at);

  const rows = [
    row('a', noon - hour), row('b', noon - 2 * hour), row('c', noon - 3 * hour),
    row('y1', noon - 24 * hour), row('y2', noon - 25 * hour),
  ];
  const up = move(rows, 'c', 'b', 'before')!;
  assert.deepEqual(ids(up), ['a', 'c', 'b', 'y1', 'y2']);
  assert.deepEqual(ids(move(rows, 'a', 'c', 'after')!), ['b', 'c', 'a', 'y1', 'y2'], 'last of a date group');
  assert.deepEqual(ids(move(rows, 'c', 'a', 'before')!), ['c', 'a', 'b', 'y1', 'y2'], 'top of the list');
  assert.equal(move(rows, 'b', 'a', 'after'), null, 'dropped where it already is');
  assert.equal(move(rows, 'b', 'b', 'after'), null, 'dropped on itself');

  // Activity the same day keeps the arrangement; new threads still go on top.
  assert.deepEqual(ids(active(up, 'b', noon + hour)), ['a', 'c', 'b', 'y1', 'y2']);
  assert.deepEqual(ids([...active(up, 'c', noon + hour), row('new', noon + 2 * hour)]), ['new', 'a', 'c', 'b', 'y1', 'y2']);
  // Untouched older threads still rise, and a later day starts over.
  assert.deepEqual(ids(active(up, 'y2', noon + hour)), ['y2', 'a', 'c', 'b', 'y1']);
  assert.deepEqual(ids(active(up, 'b', noon + 24 * hour)), ['b', 'a', 'c', 'y1', 'y2']);
  // Picking it from search brings it up regardless.
  assert.deepEqual(
    ids(up.map((entry) => (entry.id === 'c' ? { ...entry, surfacedAt: isoAt(noon + hour) } : entry))),
    ['c', 'a', 'b', 'y1', 'y2']
  );

  // Across a date header, the side it was dropped on decides the group.
  const intoToday = move(rows, 'y1', 'c', 'after')!;
  assert.deepEqual(ids(intoToday), ['a', 'b', 'c', 'y1', 'y2']);
  assert.equal(group(intoToday, 'y1'), 'Today');
  const intoYesterday = move(rows, 'a', 'y1', 'before')!;
  assert.deepEqual(ids(intoYesterday), ['b', 'c', 'a', 'y1', 'y2']);
  assert.equal(group(intoYesterday, 'a'), 'Yesterday');
  assert.equal(ids(active(intoYesterday, 'a', noon + hour))[0], 'a', 'new activity brings it back to Today');

  // Threads with the same time, and many drops into one gap, still separate.
  const tied = ['t1', 't2', 't3', 't4'].map((id) => row(id, noon - hour));
  assert.deepEqual(ids(move(tied, 't4', 't2', 'before')!), ['t1', 't4', 't2', 't3']);
  let shuffled = rows;
  for (let index = 0; index < 60; index += 1) {
    shuffled = move(shuffled, index % 2 ? 'b' : 'c', index % 2 ? 'c' : 'b', 'before') ?? shuffled;
    assert.equal(ids(shuffled)[0], 'a');
    assert.equal(ids(shuffled)[1], index % 2 ? 'b' : 'c');
  }

  // Pinned has its own order, and pinning again starts at the top.
  const pins = ['p1', 'p2', 'p3'].map((id, index) => row(id, noon, { pinnedAt: isoAt(noon - index * hour) }));
  const pinned = move(pins, 'p3', 'p1', 'before', 'pinned')!;
  assert.deepEqual(ids(pinned, 'pinned'), ['p3', 'p1', 'p2']);
  assert.ok(pinned.every((entry) => !entry.recentPlacement), 'Recent is not reordered by it');
  const repinned = pinned.map((entry) => (entry.id === 'p2' ? { ...entry, pinnedAt: isoAt(noon + hour) } : entry));
  assert.deepEqual(ids(repinned, 'pinned'), ['p2', 'p3', 'p1']);
}

// The store saves placements on their threads and leaves the others alone.
{
  const first = store().createThread(projectId, 'Placed', { select: false });
  const second = store().createThread(projectId, 'Not placed', { select: false });
  const before = thread(second);
  store().placeSidebarThreads('recentPlacement', new Map([[first, { rank: 2, base: 1 }]]));
  assert.deepEqual(thread(first).recentPlacement, { rank: 2, base: 1 });
  assert.equal(thread(second), before);
}

// Moving a keyed row can skip mouseleave. Simulate the pointerover Chromium
// sends to the replacement, both during the delay and with a visible card.
{
  const previousWindow = window;
  let pending: (() => void) | undefined;
  const events = Object.assign(new EventTarget(), {
    setTimeout: (fn: () => void) => {
      pending = fn;
      return 1;
    },
    clearTimeout: () => {
      pending = undefined;
    },
  });
  Object.assign(globalThis, { window: events });
  let hovered = true;
  let visible = false;
  const row = { matches: () => hovered, contains: () => hovered } as HTMLElement;
  const start = () =>
    startThreadHover(
      row,
      () => { visible = true; },
      () => { visible = false; }
    );

  start();
  pending!();
  events.dispatchEvent(new Event('pointerover'));
  assert.equal(visible, true, 'moving to a button inside the row keeps the card');
  hovered = false;
  events.dispatchEvent(new Event('pointerover'));
  assert.equal(visible, false, 'the previous row loses its card even without mouseleave');

  hovered = true;
  start();
  hovered = false;
  pending!();
  assert.equal(visible, false, 'a delayed callback cannot open a card for a displaced row');

  hovered = true;
  start();
  events.dispatchEvent(new Event('blur'));
  assert.equal(pending, undefined, 'switching windows cancels the pending preview');
  Object.assign(globalThis, { window: previousWindow });
}

console.log('sidebar v2 tests passed');
