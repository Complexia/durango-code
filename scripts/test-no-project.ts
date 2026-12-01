import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const workspaceSource = await readFile(new URL('../src/app/CodeWorkspace.tsx', import.meta.url), 'utf8');
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
const transcriptHead = deferred<{ ok: boolean; value: string }>();
const headRequested = deferred<void>();
const existingProject = { id: 'repository', name: 'Existing project', path: '/tmp/existing' };
// Epics were removed; a store written before then must drop them on save.
const retiredEpic = { id: 'epic', name: 'Retired epic', createdAt: '2026-09-01T00:00:00Z' };
let savedValue = JSON.stringify({
  version: 1,
  state: {
    projects: [existingProject],
    epics: [retiredEpic],
    selectedEpicId: retiredEpic.id,
    epicsSettings: { enabled: true },
    selectedProjectId: existingProject.id,
    workspacePath: existingProject.path,
    // A copied profile must adopt this machine's path after hydration.
    noProject: { id: 'orion:no-project', name: 'No project', path: '/old-machine/chats' },
    deploymentSettings: { preferAgentDeploys: true },
    threads: [],
  },
});
const originalValue = savedValue;
const writes: string[] = [];
let directoryRequests = 0;
const bridge = {
  loadStore: async () => savedValue,
  loadThreadShells: async () => {
    headRequested.resolve();
    return transcriptHead.promise;
  },
  saveStore: async (value: string) => {
    writes.push(value);
    savedValue = value;
    return true;
  },
  getNoProjectDir: async () => {
    directoryRequests += 1;
    return '/this-machine/chats';
  },
};
// All storage and IPC are in memory; these checks never touch the user's profile.
Object.assign(globalThis, {
  window: { addEventListener() {}, localStorage: { getItem: () => null }, orion: bridge },
});
const { useOrionStore, flushOrionStoreSave, findProjectById, isNoProjectId, NO_PROJECT_ID } =
  await import('../src/store');
const { bindNoProjectDirectoryAfterHydration } =
  await import('../src/app/hooks/useAppLifecycleAndAuth');
await headRequested.promise;

// Execute the actual startup effect with the real persisted store. Keeping
// hydration pending beyond the save debounce reproduces the former data loss.
const mount = () =>
  bindNoProjectDirectoryAfterHydration(useOrionStore, useOrionStore.getState().setNoProjectPath);

// Strict Mode's first mount is disposed before hydration; only its replacement
// may initialize the scratch workspace.
const disposeFirst = mount();
disposeFirst();
const disposeActive = mount();
await new Promise((resolve) => setTimeout(resolve, 450));
assert.equal(useOrionStore.persist.hasHydrated(), false);
assert.equal(directoryRequests, 0);
assert.deepEqual(writes, [], 'Startup must not persist an unhydrated default store');
assert.equal(savedValue, originalValue);

const hydrated = new Promise<void>((resolve) => {
  const unsubscribe = useOrionStore.persist.onFinishHydration(() => {
    unsubscribe();
    resolve();
  });
});
transcriptHead.resolve({ ok: true, value: JSON.stringify({ version: 2, present: true, shells: [], threads: [] }) });
await hydrated;
await Promise.resolve();
assert.equal(directoryRequests, 1, 'The disposed effect must not initialize after hydration');
assert.equal(useOrionStore.getState().noProject?.path, '/this-machine/chats');
assert.equal(await flushOrionStoreSave(), true);
const savedState = JSON.parse(savedValue).state;
assert.deepEqual(savedState.projects, [existingProject]);
assert.equal(savedState.epics, undefined, 'Retired Epics state must not be re-saved');
assert.equal(savedState.selectedEpicId, undefined);
assert.equal(savedState.epicsSettings, undefined);
assert.equal(savedState.deploymentSettings.preferAgentDeploys, true);
assert.equal(savedState.noProject.path, '/this-machine/chats');
disposeActive();

// Already-hydrated mounts can request immediately, but late IPC responses
// must not update the store after unmount.
const lateDirectory = deferred<string>();
bridge.getNoProjectDir = () => lateDirectory.promise;
const disposeLate = mount();
disposeLate();
lateDirectory.resolve('/cancelled/chats');
await Promise.resolve();
assert.equal(useOrionStore.getState().noProject?.path, '/this-machine/chats');

const lookup = workspaceSource.match(/const selectedProject =[\s\S]*?;/)?.[0];
assert.ok(lookup);
const resolveCodeProject = new Function(
  'projects', 'noProject', 'selectedProjectId', 'findProjectById', 'isNoProjectId',
  `${lookup}\nreturn selectedProject;`
);
const noProject = useOrionStore.getState().noProject;
for (const [selectedId, scratch, expected] of [
  [NO_PROJECT_ID, noProject, noProject],
  [NO_PROJECT_ID, null, null],
  [existingProject.id, noProject, existingProject],
  [null, noProject, existingProject],
] as const) {
  assert.equal(
    resolveCodeProject([existingProject], scratch, selectedId, findProjectById, isNoProjectId),
    expected,
    'Code must resolve the selected chat workspace without falling back to an unrelated repository'
  );
}
console.log('No project hydration, cancellation, and Code workspace regressions passed.');

// Initial workspace recovery & No-project turn preflight regressions.
const { planInitialWorkspaceRecovery, isMissingWorkspaceError } = await import('../src/app/workspaceRecovery');
const { isNoProjectPath, prepareAgentWorkspace } = await import('../src/main/agent-run-preflight.js');

assert.equal(isNoProjectPath('/var/folders/x/chats/', '/private/var/folders/x/chats', 'darwin'), true);
assert.equal(isNoProjectPath('/tmp/other', '/tmp/chats', 'darwin'), false);

// Stale or empty No-project path must normalize to the live scratch dir and recreate it.
const createdDirs: string[] = [];
const preparedStaleNoProject = await prepareAgentWorkspace({
  projectId: NO_PROJECT_ID,
  projectPath: '/old-machine/chats',
  noProjectDir: '/this-machine/chats',
  mkdir: async (dir) => {
    createdDirs.push(String(dir));
  },
  stat: async (dir) => ({ isDirectory: () => String(dir) === '/this-machine/chats' }),
});
assert.deepEqual(preparedStaleNoProject, { ok: true, projectPath: '/this-machine/chats' });
assert.deepEqual(createdDirs, ['/this-machine/chats']);

const preparedMissingProject = await prepareAgentWorkspace({
  projectId: 'proj-1',
  projectPath: '/gone/repo',
  noProjectDir: '/this-machine/chats',
  stat: async () => {
    const err = new Error('ENOENT') as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  },
});
assert.equal(preparedMissingProject.ok, false);
assert.equal(isMissingWorkspaceError(preparedMissingProject.ok ? '' : preparedMissingProject.error), true);

// Startup reconciliation: an untouched empty thread on a deleted project falls back to No project
// (or the next existing project), while a thread with message history is preserved.
const deadProject = { id: 'p-dead', name: 'Deleted', path: '/Users/new/deleted-repo' };
const liveProject = { id: 'p-live', name: 'Live', path: '/Users/new/live-repo' };
const scratchProject = { id: NO_PROJECT_ID, name: 'No project', path: '/this-machine/chats' };
const emptyThreadOnDead = {
  id: 't-empty',
  projectId: deadProject.id,
  title: 'Thread 17:38',
  modelId: 'codex:gpt-6.1-sol',
  createdAt: '2026-12-01T00:00:00Z',
  status: 'idle' as const,
  summary: { messageCount: 0 },
};
const fallbackToNoProjectPlan = planInitialWorkspaceRecovery({
  projects: [deadProject],
  noProject: scratchProject,
  workspacePath: deadProject.path,
  selectedProjectId: deadProject.id,
  selectedThread: emptyThreadOnDead as any,
  existingDirs: { [deadProject.path]: false },
});
assert.deepEqual(fallbackToNoProjectPlan.missingProjectPaths, [deadProject.path]);
assert.equal(fallbackToNoProjectPlan.workspacePath, null);
assert.equal(fallbackToNoProjectPlan.selectedProjectId, NO_PROJECT_ID);
assert.deepEqual(fallbackToNoProjectPlan.threadPatch, {
  threadId: 't-empty',
  patch: { projectId: NO_PROJECT_ID },
});

const fallbackToLiveProjectPlan = planInitialWorkspaceRecovery({
  projects: [deadProject, liveProject],
  noProject: scratchProject,
  workspacePath: deadProject.path,
  selectedProjectId: deadProject.id,
  selectedThread: emptyThreadOnDead as any,
  existingDirs: { [deadProject.path]: false, [liveProject.path]: true },
});
assert.equal(fallbackToLiveProjectPlan.workspacePath, liveProject.path);
assert.equal(fallbackToLiveProjectPlan.selectedProjectId, liveProject.id);
assert.deepEqual(fallbackToLiveProjectPlan.threadPatch, {
  threadId: 't-empty',
  patch: { projectId: liveProject.id },
});

const historyThreadOnDead = { ...emptyThreadOnDead, id: 't-history', summary: { messageCount: 2 } };
const preserveHistoryPlan = planInitialWorkspaceRecovery({
  projects: [deadProject],
  noProject: scratchProject,
  workspacePath: deadProject.path,
  selectedProjectId: deadProject.id,
  selectedThread: historyThreadOnDead as any,
  existingDirs: { [deadProject.path]: false },
});
assert.equal(preserveHistoryPlan.threadPatch, undefined, 'threads with history must not be silently rebound');

console.log('Initial workspace recovery and preflight regressions passed.');
