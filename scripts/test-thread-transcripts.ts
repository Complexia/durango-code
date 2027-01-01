import assert from 'node:assert/strict';
import { actionCompletionTurn, appendActionCompletions, deliverActionCompletions } from '../src/app/actionCompletions';
import { mergeShellWithStored, summarizeThreadMessages, threadShellOf } from '../src/thread-shell.js';

// The store keeps every thread's shell and only some transcripts: the open
// panes' at startup, others when something needs them. Checks that loading is
// lazy, that a change to a transcript that isn't loaded waits for it instead
// of being lost, that saves never store a thread without its messages, that
// eviction never drops unsaved work, and that streaming touches only its own
// transcript. "Disk" is an in-memory map that saves the way main does.
type Stored = Record<string, unknown> & { id: string; messages: Array<Record<string, unknown>> };

const project = { id: 'project', name: 'Project', path: '/tmp/project' };
const message = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  role: 'agent',
  kind: 'agent-run',
  content: `${id} text`,
  status: 'done',
  ts: '2026-10-01T00:00:01.000Z',
  ...extra,
});
const thread = (id: string, extra: Record<string, unknown> = {}): Stored => ({
  id,
  projectId: project.id,
  title: id,
  status: 'idle',
  modelId: 'claude:test',
  accessMode: 'full-access',
  createdAt: '2026-10-01T00:00:00.000Z',
  messages: [message(`${id}-m1`)],
  ...extra,
});

const disk = new Map<string, Stored>(
  [
    // The open pane: a branch copy whose inherited subagent details the
    // manifest leaves out.
    thread('open', {
      inheritedSubagent: { id: 'isa', providerId: 'codex', kind: 'reviewer', prompt: 'inherited prompt', summary: 'inherited report' },
    }),
    thread('cold'),
    thread('cold-2'),
    // Running when the previous session ended: its run died with the app.
    thread('interrupted', { status: 'running', messages: [message('i-m1', { status: 'running', startedAt: '2026-10-01T00:00:01.000Z' })] }),
    thread('subagent', {
      parentThreadId: 'open',
      subagent: { id: 'sa', providerId: 'claude', kind: 'Explore', prompt: 'long prompt', summary: 'long report' },
    }),
    // Families to branch: one whose child loads slowly, one whose child can't be read.
    thread('family'),
    thread('family-child', { parentThreadId: 'family' }),
    thread('broken-family'),
    thread('broken-child', { parentThreadId: 'broken-family' }),
    thread('quit-mid-load'),
  ].map((entry) => [entry.id, entry])
);
const order = [...disk.keys()];

// What main's manifest holds for each thread (thread-storage.js): the shell
// without subagent details, plus the summary.
const manifestShell = (entry: Stored) => {
  const shell = threadShellOf(entry) as Record<string, unknown>;
  for (const key of ['subagent', 'inheritedSubagent']) {
    if (!shell[key]) continue;
    const { prompt: _prompt, summary: _summary, ...light } = shell[key] as Record<string, unknown>;
    shell[key] = light;
  }
  return { ...shell, summary: summarizeThreadMessages(entry.messages as never) };
};

type Patch = { upserts: Stored[]; shells: Array<Record<string, unknown> & { id: string }>; deletes: string[]; order?: string[] };
const saves: Patch[] = [];
const syncSaves: Patch[] = [];
const batchRequests: string[][] = [];
let failSaves = false;
let recovery: Pick<Patch, 'upserts' | 'deletes'> | null = null;
const getRecovery = () => recovery;
const { getStorageHealth, threadLoadFailed } = await import('../src/store/storageHealth');
const unreadableIds = new Set<string>();
// Per-thread load gates: a gated thread's load waits until it is opened.
const gates = new Map<string, { promise: Promise<void>; open: () => void }>();
const gate = (id: string) => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  gates.set(id, { promise, open });
  return () => {
    gates.delete(id);
    open();
  };
};
let releaseBatch: (() => void) | null = null;
const applyPatch = (patch: Patch) => {
  for (const upsert of patch.upserts) disk.set(upsert.id, structuredClone(upsert));
  for (const shell of patch.shells) {
    assert.ok(!('messages' in shell), 'a shell-only save carries no transcript');
    disk.set(shell.id, structuredClone(mergeShellWithStored(shell, disk.get(shell.id) ?? null)) as Stored);
  }
  for (const id of patch.deletes) disk.delete(id);
};
const storeSaves: string[] = [];
const unloadListeners: Array<() => void> = [];
const bridge = {
  loadStore: async () =>
    JSON.stringify({
      version: 1,
      state: {
        projects: [project],
        selectedThreadId: 'open',
        paneThreadIds: ['open'],
        sidebarV2Settings: { enabled: true, version: 2, settledExistingAt: '2026-10-01T00:00:00.000Z' },
      },
    }),
  saveStore: async (value: string) => {
    storeSaves.push(value);
    return true;
  },
  loadThreadShells: async (input: { ids?: string[] }) => ({
    ok: true,
    value: JSON.stringify({
      version: 2,
      present: true,
      shells: order.map((id) => manifestShell(disk.get(id)!)),
      threads: (input.ids ?? []).flatMap((id) => (disk.has(id) ? [disk.get(id)] : [])),
    }),
  }),
  loadThreadsBatch: async (input: { ids: string[] }) => {
    batchRequests.push(input.ids);
    if (input.ids.some((id) => unreadableIds.has(id))) return { ok: false };
    for (const id of input.ids) await gates.get(id)?.promise;
    if (releaseBatch === null) {
      await new Promise<void>((resolve) => {
        releaseBatch = resolve;
      });
    }
    return {
      ok: true,
      value: JSON.stringify({
        version: 2,
        consumed: input.ids.length,
        threads: input.ids.flatMap((id) => (disk.has(id) ? [disk.get(id)] : [])),
      }),
    };
  },
  saveThreadRecoverySync: (patch: typeof recovery) => {
    recovery = structuredClone(patch);
    return true;
  },
  saveThreads: async (patch: Patch) => {
    if (failSaves) return false;
    saves.push(structuredClone(patch));
    applyPatch(patch);
    return true;
  },
  loadThreadSync: (id: string) => ({ ok: true, value: disk.has(id) ? JSON.stringify(disk.get(id)) : null }),
  saveThreadsSync: (patch: Patch) => {
    syncSaves.push(structuredClone(patch));
    applyPatch(patch);
    return true;
  },
  getNoProjectDir: async () => '/tmp/no-project',
};
Object.assign(globalThis, {
  window: {
    addEventListener(type: string, listener: () => void) {
      if (type === 'beforeunload') unloadListeners.push(listener);
    },
    localStorage: { getItem: () => null },
    orion: bridge,
  },
});
const {
  useOrionStore,
  ensureThreadTranscript,
  evictTranscripts,
  findThread,
  flushOrionStoreSave,
  flushOrionThreadsSave,
  holdThreadTranscript,
  isThreadTranscriptLoaded,
} = await import('../src/store');

await new Promise<void>((resolve) => {
  if (useOrionStore.persist.hasHydrated()) resolve();
  else useOrionStore.persist.onFinishHydration(() => resolve());
});
const store = useOrionStore.getState;
const shell = (id: string) => findThread(store().threads, id)!;
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const release = () => {
  const resolve = releaseBatch;
  releaseBatch = () => {};
  resolve?.();
};

// --- Startup: every shell, only the open pane's transcript.
assert.deepEqual(store().threads.map((entry) => entry.id), order, 'every thread is listed, in stored order');
assert.deepEqual(Object.keys(store().transcripts), ['open'], 'only the open pane has its transcript');
assert.deepEqual(batchRequests, [], 'nothing else was read at startup');
assert.equal(shell('cold').summary.messageCount, 1, 'shells know their transcript without it');
assert.equal(shell('interrupted').status, 'idle', "a thread left 'running' by the last session is idle");
assert.deepEqual(shell('interrupted').summary.runningRunStarts, [], 'its dead run no longer counts as working');
assert.equal(shell('interrupted').summary.lastAgentRun?.status, 'stopped');
assert.equal(shell('subagent').subagent?.prompt, undefined, 'the manifest shell leaves out subagent details');
assert.equal(
  shell('open').inheritedSubagent?.prompt,
  'inherited prompt',
  'a pane loaded at startup gets its subagent details back, so a whole-thread save keeps them'
);

// --- Streaming touches only its own transcript: no shell, no store file.
await flushOrionThreadsSave();
assert.equal(
  disk.get('interrupted')!.status,
  'idle',
  'startup shell recovery persists idle status to disk without waiting to open the thread'
);
// The first update after launch writes the store file once (migrations).
store().setActiveTab('agents');
await flushOrionStoreSave();
const threadsBefore = store().threads;
const storeSavesBefore = storeSaves.length;
const runId = store().addMessageToThread('open', { role: 'agent', content: '', kind: 'agent-run', status: 'running' });
const threadsAfterAdd = store().threads;
assert.notEqual(threadsAfterAdd, threadsBefore, 'a new message updates the shell summary');
for (let index = 0; index < 1000; index += 1) store().appendToThreadMessage('open', runId, 'x');
store().addActivityToThreadMessage('open', runId, { type: 'tool', title: 'Read file' });
assert.equal(store().threads, threadsAfterAdd, 'streamed text and activity never replace the thread list');
assert.equal(store().transcripts.open.messages.at(-1)?.content.length, 1000);
await settle(500);
assert.equal(storeSaves.length, storeSavesBefore, 'streaming writes no store file (persisted fields unchanged)');

// --- A shell change of a loaded thread whose transcript is saved goes as a
// shell too: main never rewrites (or reads) a transcript for a rename or pin.
assert.ok(await flushOrionThreadsSave());
store().updateThread('open', { pinnedAt: '2026-10-03T00:00:00.000Z', title: 'Open (renamed)' });
assert.ok(await flushOrionThreadsSave());
const openRename = saves.at(-1)!;
assert.deepEqual(openRename.shells.map((entry) => entry.id), ['open'], 'a loaded thread is saved shell-only');
assert.equal(openRename.upserts.length, 0, 'with no transcript in the patch');
assert.equal(disk.get('open')!.title, 'Open (renamed)');
assert.ok(disk.get('open')!.messages.length > 1, 'the stored transcript is untouched');

// --- A shell change of an unloaded thread saves shell-only and keeps its messages.
store().updateThread('cold', { title: 'Renamed while unloaded' });
assert.equal(isThreadTranscriptLoaded('cold'), false, 'a shell change loads nothing');
assert.ok(await flushOrionThreadsSave());
const renameSave = saves.at(-1)!;
assert.deepEqual(renameSave.shells.map((entry) => entry.id), ['cold']);
assert.ok(!renameSave.upserts.some((entry) => entry.id === 'cold'), 'no whole-thread write without the transcript');
assert.equal(disk.get('cold')!.title, 'Renamed while unloaded');
assert.deepEqual(disk.get('cold')!.messages, [message('cold-m1')], 'the stored messages survive a shell-only save');
assert.equal(
  (disk.get('subagent')!.subagent as { prompt?: string }).prompt,
  'long prompt',
  'untouched subagent details stay stored'
);

// A shell-only save of a subagent thread keeps the details the light shell lacks.
store().updateThread('subagent', { title: 'Explore (renamed)' });
assert.ok(await flushOrionThreadsSave());
assert.deepEqual(disk.get('subagent')!.subagent, {
  id: 'sa',
  providerId: 'claude',
  kind: 'Explore',
  prompt: 'long prompt',
  summary: 'long report',
});

// --- A change to an unloaded transcript waits for it, then applies in order.
const queuedId = store().addMessageToThread('cold-2', { role: 'user', content: 'follow-up' });
store().updateThreadMessage('cold-2', queuedId, { content: 'follow-up (edited)' });
assert.equal(isThreadTranscriptLoaded('cold-2'), false, 'still loading');
await settle();
assert.deepEqual(batchRequests.at(-1), ['cold-2'], 'the change loaded the transcript');
release();
await ensureThreadTranscript('cold-2');
assert.deepEqual(
  store().transcripts['cold-2'].messages.map((entry) => [entry.id, entry.content]),
  [['cold-2-m1', 'cold-2-m1 text'], [queuedId, 'follow-up (edited)']],
  'stored messages first, then the queued changes, nothing lost'
);
assert.equal(shell('cold-2').summary.messageCount, 2);
assert.ok(await flushOrionThreadsSave());
assert.deepEqual(disk.get('cold-2')!.messages.length, 2, 'the loaded and changed transcript is saved whole');

// --- Loading after a shell update keeps the shell as the store has it.
store().updateThread('subagent', { title: 'Newest title' });
const loaded = await ensureThreadTranscript('subagent');
assert.ok(loaded);
assert.equal(shell('subagent').title, 'Newest title', 'a load never reverts a newer shell field');
assert.equal(shell('subagent').subagent?.prompt, 'long prompt', 'a load fills in subagent details');

// --- An interrupted run is closed out when its transcript loads.
await ensureThreadTranscript('interrupted');
const interrupted = store().transcripts.interrupted.messages[0];
assert.equal(interrupted.status, 'stopped');
assert.equal(interrupted.statusText, 'Interrupted by app restart.');
assert.ok(await flushOrionThreadsSave());
assert.equal(disk.get('interrupted')!.messages[0].status, 'stopped', 'and that cleanup is saved');

// --- Eviction drops saved transcripts nothing needs, never unsaved ones.
store().selectThread('cold-2');
store().selectThread('open');
// cold-2 and open were opened recently; subagent and interrupted were only loaded.
failSaves = true;
store().appendToThreadMessage('subagent', 'subagent-m1', ' more');
assert.equal(await flushOrionThreadsSave(), false);
assert.ok(getStorageHealth().threadSaveFailed);
assert.ok(getRecovery()?.upserts.some((entry) => entry.id === 'subagent'));
evictTranscripts();
assert.ok(isThreadTranscriptLoaded('subagent'), 'a transcript whose save failed is never evicted');
assert.equal(isThreadTranscriptLoaded('interrupted'), false, 'a saved transcript nothing needs is evicted');
assert.ok(isThreadTranscriptLoaded('open'), 'the open pane stays');
assert.ok(isThreadTranscriptLoaded('cold-2'), 'a recently opened thread stays');
failSaves = false;
assert.ok(await flushOrionThreadsSave());
assert.equal(getStorageHealth().threadSaveFailed, false);
assert.equal(getRecovery(), null, 'recovery is cleared after a successful commit');
const hold = holdThreadTranscript('subagent');
evictTranscripts(1);
assert.ok(isThreadTranscriptLoaded('open'), 'active panes are exempt from the memory budget');
assert.equal(isThreadTranscriptLoaded('cold-2'), false, 'the memory cap overrides recency');
assert.match(String(disk.get('subagent')!.messages[0].content), / more$/, 'the retried save has the change');
evictTranscripts();
assert.ok(isThreadTranscriptLoaded('subagent'), 'a held transcript stays');
hold();
evictTranscripts();
assert.equal(isThreadTranscriptLoaded('subagent'), false, 'once saved and released it is evicted');
// Running threads stay loaded.
await ensureThreadTranscript('cold');
store().updateThread('cold', { status: 'running' });
await flushOrionThreadsSave();
evictTranscripts();
assert.ok(isThreadTranscriptLoaded('cold'), 'a running thread keeps its transcript');
store().updateThread('cold', { status: 'done' });

// --- Quitting: unsaved transcripts are written whole, shells shell-only.
// (A transcript change and a shell change of the same thread go as one whole
// thread; a shell change alone never carries the transcript.)
store().appendToThreadMessage('open', runId, ' tail');
store().updateThread('cold-2', { title: 'Retitled before quitting' });
evictTranscripts();
store().updateThread('interrupted', { pinnedAt: '2026-10-02T00:00:00.000Z' });
for (const listener of unloadListeners) listener();
const quit = syncSaves.at(-1)!;
assert.ok(quit.upserts.some((entry) => entry.id === 'open'), 'the streamed transcript is flushed whole');
assert.ok(quit.shells.some((entry) => entry.id === 'interrupted'), 'an unloaded thread is flushed shell-only');
assert.ok(!quit.upserts.some((entry) => entry.id === 'interrupted'));
assert.equal(disk.get('interrupted')!.messages[0].status, 'stopped', 'its stored messages are untouched');
assert.ok(disk.get('open')!.messages.some((entry) => String(entry.content).endsWith(' tail')));

// --- Branching holds the family's transcripts while they load.
await ensureThreadTranscript('family');
const openChild = gate('family-child');
const branching = store().branchThread('family');
await settle();
evictTranscripts();
assert.ok(isThreadTranscriptLoaded('family'), 'the source stays loaded while its children load');
openChild();
const branchId = await branching;
assert.ok(branchId, 'the branch is made');
const branchCopies = store().threads.filter((entry) => entry.id === branchId || entry.parentThreadId === branchId);
assert.equal(branchCopies.length, 2, 'the settled subagent is copied along');
assert.deepEqual(
  store().transcripts[branchCopies.find((entry) => entry.id !== branchId)!.id].messages.map((entry) => entry.id),
  ['family-child-m1'],
  'with its transcript'
);
evictTranscripts();
assert.equal(isThreadTranscriptLoaded('family-child'), false, 'and the holds are released after');

// A subagent whose transcript can't be read fails the branch instead of
// leaving the subagent out of it.
unreadableIds.add('broken-child');
const threadCount = store().threads.length;
await assert.rejects(store().branchThread('broken-family'), /could not be read/);
assert.equal(store().threads.length, threadCount, 'no partial branch is made');
assert.ok(threadLoadFailed('broken-child'));
unreadableIds.delete('broken-child');
await ensureThreadTranscript('broken-child');
assert.equal(threadLoadFailed('broken-child'), false, 'a successful retry clears the transcript error');

// --- Quitting while a transcript loads keeps the changes waiting for it.
const openQuit = gate('quit-mid-load');
const queuedOnQuit = store().addMessageToThread('quit-mid-load', { role: 'user', content: 'sent while loading' });
await settle();
assert.equal(isThreadTranscriptLoaded('quit-mid-load'), false, 'still loading');
for (const listener of unloadListeners) listener();
const quitMidLoad = syncSaves.at(-1)!.upserts.find((entry) => entry.id === 'quit-mid-load');
assert.ok(quitMidLoad, 'the unload flush saves the thread whose changes were waiting');
assert.deepEqual(
  quitMidLoad.messages.map((entry) => entry.id),
  ['quit-mid-load-m1', queuedOnQuit],
  'stored messages plus the queued change'
);
assert.deepEqual(disk.get('quit-mid-load')!.messages.map((entry) => entry.id), ['quit-mid-load-m1', queuedOnQuit]);
openQuit();
await ensureThreadTranscript('quit-mid-load');

// --- Deleting a thread whose transcript is loading drops it for good.
assert.equal(isThreadTranscriptLoaded('interrupted'), false);
releaseBatch = null;
const pending = ensureThreadTranscript('interrupted').catch(() => null);
await settle();
store().deleteThread('interrupted');
release();
await pending;
assert.equal(isThreadTranscriptLoaded('interrupted'), false, 'a deleted thread does not come back with its load');
assert.equal(findThread(store().threads, 'interrupted'), undefined);
assert.ok(await flushOrionThreadsSave());
assert.ok(saves.at(-1)!.deletes.includes('interrupted'));
assert.equal(disk.has('interrupted'), false);

// --- Queued message reducers update only the targeted thread slot in O(1) via threadIndexById.
{
  const beforeThreads = store().threads;
  const target = beforeThreads.find((t) => t.id === 'quit-mid-load');
  const untouched = beforeThreads.find((t) => t.id !== 'quit-mid-load');
  assert.ok(target && untouched, 'need two threads to verify untouched reference stability');
  const qid = store().queueMessageToThread(target.id, { content: 'follow up', createdAt: new Date().toISOString() });
  const afterQueue = store().threads;
  assert.strictEqual(
    afterQueue.find((t) => t.id === untouched.id),
    untouched,
    'queueMessageToThread preserves unrelated thread references'
  );
  assert.deepEqual(
    afterQueue.find((t) => t.id === target.id)?.queuedMessages?.map((m) => m.id),
    [qid]
  );
  store().removeQueuedThreadMessage(target.id, 'non-existent');
  assert.strictEqual(store().threads, afterQueue, 'removing a missing queued message is a no-op');
  store().removeQueuedThreadMessage(target.id, qid);
  assert.deepEqual(store().threads.find((t) => t.id === target.id)?.queuedMessages, []);
  assert.strictEqual(
    store().threads.find((t) => t.id === untouched.id),
    untouched,
    'removeQueuedThreadMessage preserves unrelated thread references'
  );
}

// Action completions survive a save without becoming editable messages.
{
  const id = 'quit-mid-load';
  const host = () => findThread(store().threads, id)!;
  const current = () => host().pendingActionCompletions;
  const manual = { text: 'Done: sign in', title: 'You marked it done' };
  const detected = { text: 'Done: approve (check succeeded)', title: 'Check succeeded' };
  const batch = actionCompletionTurn([manual, detected]);
  assert.equal(batch.prompt, [manual.text, detected.text].join('\n\n'));
  assert.equal(batch.options.initialActivities.length, 2);
  store().updateThread(id, appendActionCompletions(host(), [manual]));
  assert.ok(await flushOrionThreadsSave());
  assert.deepEqual(disk.get(id)?.pendingActionCompletions, [manual]);
  assert.deepEqual(host().queuedMessages, []);
  const acknowledge = (pendingActionCompletions: ReturnType<typeof current>) =>
    store().updateThread(id, { pendingActionCompletions });
  const errors: string[] = [];
  const retry = (error: string) => errors.push(error);
  await deliverActionCompletions(current()!, current, async () => ({ ok: false, error: 'busy' }), acknowledge, retry);
  assert.deepEqual(errors, ['busy']);
  assert.deepEqual(current(), [manual]);
  await deliverActionCompletions(current()!, current, async (prompt, options) => {
    assert.equal(prompt, manual.text);
    assert.ok(options.omitUserMessage && options.continuation && options.preserveRemoteHop);
    assert.equal(options.initialActivities[0].title, manual.title);
    assert.equal(actionCompletionTurn(options.actionCompletions).prompt, prompt, 'Retry retains the silent prompt');
    store().updateThread(id, appendActionCompletions(host(), [detected]));
    return { ok: true };
  }, acknowledge, retry);
  assert.deepEqual(current(), [detected], 'a later completion is still pending');
  await deliverActionCompletions(current()!, current, async (_, options) => {
    acknowledge(undefined); // Stop during preflight
    assert.ok(options.shouldCancel());
    return { ok: false, error: 'Cancelled.' };
  }, acknowledge, retry);
  assert.equal(current(), undefined);
  assert.deepEqual(errors, ['busy']);
  assert.deepEqual(host().queuedMessages, []);
}

// --- Single-IPC hydrateStore: mid-hydration removeItem cancels stale hydration and health updates.
{
  const { orionStorage } = await import('../src/store/persistence');
  const { getStorageHealth } = await import('../src/store/storageHealth');
  const orionBridge = (globalThis.window as unknown as { orion: Record<string, unknown> }).orion;
  let releaseHydrate: ((value: unknown) => void) | null = null;
  orionBridge.hydrateStore = () =>
    new Promise((resolve) => {
      releaseHydrate = resolve;
    });
  orionBridge.clearStore = async () => true;

  const hydratePromise = orionStorage.getItem('orion-storage');
  // Clear storage while hydrateStore is still in flight.
  await orionStorage.removeItem('orion-storage');
  // Now resolve the stale hydrateStore with a failing store + shells payload.
  releaseHydrate!({
    store: { ok: false, value: null },
    shells: { ok: false },
  });
  const staleResult = await hydratePromise;
  assert.equal(staleResult, null, 'mid-hydration removeItem discards stale hydrateStore result');
  assert.equal(getStorageHealth().settingsUnavailable, false, 'stale hydrateStore failure does not flip settingsUnavailable after clear');
  assert.equal(getStorageHealth().historyUnavailable, false, 'stale hydrateStore failure does not flip historyUnavailable after clear');

  // Verify single-IPC hydrateStore succeeds without calling loadStore / loadThreadShells.
  const prevLoadStore = orionBridge.loadStore;
  const prevLoadShells = orionBridge.loadThreadShells;
  orionBridge.loadStore = () => {
    throw new Error('hydrateStore should not call loadStore');
  };
  orionBridge.loadThreadShells = () => {
    throw new Error('hydrateStore should not call loadThreadShells');
  };
  const h1 = thread('h1');
  orionBridge.hydrateStore = async () => ({
    store: { ok: true, value: JSON.stringify({ version: 1, state: { selectedThreadId: 'h1', paneThreadIds: ['h1'] } }) },
    shells: {
      ok: true,
      value: JSON.stringify({
        version: 2,
        present: true,
        shells: [manifestShell(h1)],
        threads: [h1],
      }),
      recovery: null,
    },
  });
  const singleIpc = (await orionStorage.getItem('orion-storage')) as { state: { threads: Array<{ id: string }>; transcripts: Record<string, unknown> } } | null;
  assert.ok(singleIpc, 'single-IPC hydrateStore returns hydrated state');
  assert.deepEqual(singleIpc.state.threads.map((t) => t.id), ['h1']);
  assert.ok('h1' in singleIpc.state.transcripts, 'open-pane transcript grafted from single IPC');

  // A first launch that ended after saving its empty thread list but before
  // any settings is still a new install (null), so onboarding shows. With
  // threads on disk, only the settings were lost.
  const withoutSettings = async (threads: Array<ReturnType<typeof thread>>, recovery: unknown = null) => {
    orionBridge.hydrateStore = async () => ({
      store: { ok: true, value: null },
      shells: {
        ok: true,
        value: JSON.stringify({ version: 2, present: true, shells: threads.map(manifestShell), threads }),
        recovery,
      },
    });
    return (await orionStorage.getItem('orion-storage')) as { state: { threads: Array<{ id: string }> } } | null;
  };
  assert.equal(await withoutSettings([]), null, 'no settings and no threads is a new install');
  assert.deepEqual((await withoutSettings([h1]))?.state.threads.map((t) => t.id), ['h1']);
  assert.deepEqual((await withoutSettings([], [h1]))?.state.threads.map((t) => t.id), ['h1'], 'recovered threads are kept');
  orionBridge.loadStore = prevLoadStore;
  orionBridge.loadThreadShells = prevLoadShells;
  delete orionBridge.hydrateStore;
}

// --- Wave 2 #6: Live thought detailDelta tail clamping & adaptive save backoff.
{
  const {
    ACTIVITY_DETAIL_TRUNCATED,
    MAX_ACTIVITY_DETAIL_CHARS,
    appendBoundedActivityDetail,
    mergeBufferedActivity,
  } = await import('../src/app/activityBuffer');
  const { computeThreadsSaveDelayMs } = await import('../src/store/persistence');
  const { appendBoundedReasoningDelta, MAX_PENDING_REASONING_CHARS } = await import('../src/main/reasoning-stream.js');
  const { boundDiffPatch, DIFF_MAX_PATCH_CHARS, DIFF_PATCH_TRUNCATED, antigravityEditDiff } = await import(
    '../src/main/antigravity-protocol.js'
  );

  // 1. Streaming detailDelta clamps to newest 32 KiB tail and preserves UTF-16 surrogate pairs.
  const emoji = '🚀'; // surrogate pair (2 UTF-16 code units)
  const hugeChunk = `${emoji.repeat(20_000)}TAIL_MARKER`;
  const clamped = appendBoundedActivityDetail('', hugeChunk);
  assert.ok(clamped.length <= MAX_ACTIVITY_DETAIL_CHARS, 'clamped detail respects MAX_ACTIVITY_DETAIL_CHARS');
  assert.ok(clamped.startsWith(ACTIVITY_DETAIL_TRUNCATED), 'clamped detail carries truncation prefix');
  assert.ok(clamped.endsWith('TAIL_MARKER'), 'clamped detail keeps newest tail');
  const firstBodyChar = clamped.charCodeAt(ACTIVITY_DETAIL_TRUNCATED.length);
  assert.ok(!(firstBodyChar >= 0xdc00 && firstBodyChar <= 0xdfff), 'clamped tail never starts on a lone low surrogate');

  // Coalescing buffered activity updates keeps detailDelta bounded too.
  const merged = mergeBufferedActivity(
    { key: 'r:0', type: 'thought', title: 'Reasoning', detailDelta: 'a'.repeat(25_000), status: 'running' },
    { key: 'r:0', type: 'thought', title: 'Reasoning', detailDelta: 'b'.repeat(25_000) + 'END', status: 'running' }
  );
  assert.ok((merged.detailDelta?.length ?? 0) <= MAX_ACTIVITY_DETAIL_CHARS);
  assert.ok(merged.detailDelta?.endsWith('END'));

  // Regression checks for Neon High review findings (P1 #8, P2 #10):
  // - delta within [limit - prefix.length, limit] still includes truncation marker when base was dropped.
  const borderDelta = 'd'.repeat(MAX_ACTIVITY_DETAIL_CHARS - 10);
  const borderResult = appendBoundedActivityDetail('old-prefix-overflow', borderDelta);
  assert.ok(borderResult.startsWith(ACTIVITY_DETAIL_TRUNCATED), 'dropping base keeps truncation marker');
  assert.ok(borderResult.length <= MAX_ACTIVITY_DETAIL_CHARS);
  // - small limit <= prefix length does not drop base silently for short delta.
  assert.equal(appendBoundedActivityDetail('ab', 'cd', 3), 'bcd');
  // - single-char tail of a surrogate pair returns empty string, never a lone low surrogate.
  assert.equal(appendBoundedActivityDetail('x', '🚀', 1), '');
  assert.equal(appendBoundedReasoningDelta('x', '🚀', 1), '');
  // - mergeBufferedActivity with both next.detail and next.detailDelta resets prev.detailDelta cleanly.
  const resetMerged = mergeBufferedActivity(
    { key: 'r:1', type: 'thought', title: 'Reasoning', detailDelta: 'stale', status: 'running' },
    { key: 'r:1', type: 'thought', title: 'Reasoning', detail: 'fresh-', detailDelta: 'tail', status: 'running' }
  );
  assert.equal(resetMerged.detail, 'fresh-tail');
  assert.equal(resetMerged.detailDelta, undefined);
  // - transcriptExcerptFromLines matches tokens even when optional bodyLines is omitted.
  const { transcriptExcerptFromLines } = await import('../src/thread-shell.js');
  assert.match(
    transcriptExcerptFromLines(['First message', 'Found the nebula bug here', 'Closing note'], ['nebula']) ?? '',
    /nebula bug/
  );

  // Store reducer clamps accumulated detail across multiple dispatches.
  const targetId = store().threads[0].id;
  await ensureThreadTranscript(targetId);
  const msgId = store().addMessageToThread(targetId, { role: 'agent', kind: 'agent-run', content: '', status: 'running' });
  store().addActivityToThreadMessage(targetId, msgId, {
    key: 'r-clamp',
    type: 'thought',
    title: 'Reasoning',
    detailDelta: 'x'.repeat(24_000),
    status: 'running',
  });
  store().addActivityToThreadMessage(targetId, msgId, {
    key: 'r-clamp',
    type: 'thought',
    title: 'Reasoning',
    detailDelta: 'y'.repeat(24_000) + 'FINAL_THOUGHT',
    status: 'running',
  });
  const storedAct = store().transcripts[targetId].messages.find((m) => m.id === msgId)?.activities?.find((a) => a.key === 'r-clamp');
  assert.ok(storedAct && (storedAct.detail?.length ?? 0) <= MAX_ACTIVITY_DETAIL_CHARS);
  assert.ok(storedAct?.detail?.endsWith('FINAL_THOUGHT'));

  // Main-side pending reasoning buffer caps burst deltas cleanly.
  const mainClamped = appendBoundedReasoningDelta('a'.repeat(20_000), 'b'.repeat(20_000) + 'LIVE');
  assert.ok(mainClamped.length <= MAX_PENDING_REASONING_CHARS);
  assert.ok(mainClamped.endsWith('LIVE'));

  // 2. Antigravity diff.patch clamping keeps head <= 64 KiB cleanly on line boundaries.
  const longLines = Array.from({ length: 1200 }, (_, i) => `+line-${i}-${'z'.repeat(80)}`).join('\n');
  const boundedPatch = boundDiffPatch(longLines);
  assert.ok(boundedPatch.length <= DIFF_MAX_PATCH_CHARS);
  assert.ok(boundedPatch.endsWith(DIFF_PATCH_TRUNCATED));
  const largeOld = Array.from({ length: 300 }, (_, i) => `old-${i}-${'a'.repeat(180)}`).join('\n');
  const largeNew = Array.from({ length: 300 }, (_, i) => `new-${i}-${'b'.repeat(180)}`).join('\n');
  const computedDiff = antigravityEditDiff({
    path: 'big.ts',
    rawInput: { TargetContent: largeOld, ReplacementContent: largeNew },
    readPreEditFile: null,
  });
  assert.ok(computedDiff?.patch && computedDiff.patch.length <= DIFF_MAX_PATCH_CHARS, 'antigravityEditDiff bounds patch to <= 64 KiB');
  assert.ok(computedDiff.patch.endsWith(DIFF_PATCH_TRUNCATED));

  // 3. Adaptive THREADS_SAVE_MS backoff only backs off for large actively-running transcripts.
  const mkShell = (id: string, status: 'running' | 'idle'): Thread => ({
    id,
    projectId: 'p',
    title: id,
    status,
    modelId: 'm',
    accessMode: 'full-access',
    createdAt: '2026-10-01T00:00:00.000Z',
    summary: summarizeThreadMessages([]),
  });
  const smallTr: ThreadTranscript = { messages: [{ id: '1', role: 'agent', content: 'hi', ts: '2026-10-01T00:00:00.000Z' }] };
  const largeTr: ThreadTranscript = {
    messages: [{ id: '1', role: 'agent', content: 'x'.repeat(600 * 1024), ts: '2026-10-01T00:00:00.000Z' }],
  };
  const hugeTr: ThreadTranscript = {
    messages: [{ id: '1', role: 'agent', content: 'x'.repeat(2_200 * 1024), ts: '2026-10-01T00:00:00.000Z' }],
  };
  assert.equal(
    computeThreadsSaveDelayMs({
      blocked: true,
      dirtyTranscriptIds: ['t-huge'],
      dirtyShellCount: 0,
      pendingDeleteCount: 0,
      hasPendingOrder: false,
      threads: [mkShell('t-huge', 'running')],
      transcripts: { 't-huge': hugeTr },
    }),
    1000
  );
  assert.equal(
    computeThreadsSaveDelayMs({
      blocked: false,
      dirtyTranscriptIds: ['t-small'],
      dirtyShellCount: 0,
      pendingDeleteCount: 0,
      hasPendingOrder: false,
      threads: [mkShell('t-small', 'running')],
      transcripts: { 't-small': smallTr },
    }),
    5000
  );
  assert.equal(
    computeThreadsSaveDelayMs({
      blocked: false,
      dirtyTranscriptIds: ['t-large'],
      dirtyShellCount: 0,
      pendingDeleteCount: 0,
      hasPendingOrder: false,
      threads: [mkShell('t-large', 'running')],
      transcripts: { 't-large': largeTr },
    }),
    15_000
  );
  assert.equal(
    computeThreadsSaveDelayMs({
      blocked: false,
      dirtyTranscriptIds: ['t-huge'],
      dirtyShellCount: 0,
      pendingDeleteCount: 0,
      hasPendingOrder: false,
      threads: [mkShell('t-huge', 'running')],
      transcripts: { 't-huge': hugeTr },
    }),
    30_000
  );
  assert.equal(
    computeThreadsSaveDelayMs({
      blocked: false,
      dirtyTranscriptIds: ['t-huge'],
      dirtyShellCount: 0,
      pendingDeleteCount: 0,
      hasPendingOrder: false,
      threads: [mkShell('t-huge', 'idle')],
      transcripts: { 't-huge': hugeTr },
    }),
    5000,
    'finished huge thread drops back to 5s save cadence'
  );
  assert.equal(
    computeThreadsSaveDelayMs({
      blocked: false,
      dirtyTranscriptIds: ['t-huge'],
      dirtyShellCount: 1,
      pendingDeleteCount: 0,
      hasPendingOrder: false,
      threads: [mkShell('t-huge', 'running')],
      transcripts: { 't-huge': hugeTr },
    }),
    5000,
    'shell edits keep normal 5s save cadence'
  );

  // 4. Each large running transcript keeps its own cadence, whatever else is dirty.
  const { deferredTranscriptSaves } = await import('../src/store/persistence');
  const deferredAt = (now: number) =>
    Object.fromEntries(
      deferredTranscriptSaves({
        dirtyTranscriptIds: ['t-small', 't-large', 't-huge', 't-done', 't-unsaved', 't-gone'],
        savedAt: new Map([['t-small', 0], ['t-large', 0], ['t-huge', 0], ['t-done', 0], ['t-gone', 0]]),
        threads: [
          mkShell('t-small', 'running'),
          mkShell('t-large', 'running'),
          mkShell('t-huge', 'running'),
          mkShell('t-done', 'idle'),
          mkShell('t-unsaved', 'running'),
        ],
        transcripts: { 't-small': smallTr, 't-large': largeTr, 't-huge': hugeTr, 't-done': hugeTr, 't-unsaved': hugeTr },
        now,
      })
    );
  assert.deepEqual(deferredAt(5_000), { 't-large': 10_000, 't-huge': 25_000 });
  assert.deepEqual(deferredAt(15_000), { 't-huge': 15_000 });
  assert.deepEqual(deferredAt(30_000), {});

  // End to end: a small thread's autosave leaves a just-saved large one alone,
  // and an explicit save still writes it.
  const { flushOrionThreadsSave: flushAll } = await import('../src/store/persistence');
  const bigId = targetId;
  const smallId = store().threads.find((entry) => entry.id !== bigId && store().transcripts[entry.id])!.id;
  store().updateThread(bigId, { status: 'running' });
  store().addMessageToThread(bigId, { role: 'agent', kind: 'agent-run', content: 'x'.repeat(600 * 1024), status: 'running' });
  assert.ok(await flushAll());
  const before = saves.length;
  store().addMessageToThread(bigId, { role: 'agent', kind: 'agent-run', content: 'later work', status: 'running' });
  store().addMessageToThread(smallId, { role: 'user', content: 'small change' });
  await new Promise((resolve) => setTimeout(resolve, 5_600));
  const autosaved = saves.slice(before).flatMap((patch) => patch.upserts.map((entry) => entry.id));
  assert.ok(autosaved.includes(smallId), 'the small thread is saved on the normal cadence');
  assert.ok(!autosaved.includes(bigId), 'the large running thread waits for its own turn');
  assert.ok(await flushAll());
  assert.ok(
    disk.get(bigId)?.messages.some((entry) => entry.content === 'later work'),
    'an explicit save writes the waiting thread'
  );
}

console.log('Thread shell hydration, lazy transcripts, eviction and save safety checks passed.');
