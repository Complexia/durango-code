// Exercise both renderer entry points with real Git, IPC handlers and the
// confirmation queue. No account, Source service or paired machine required.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'bun:test';
import { useConfirmDialog } from '../src/app/ConfirmDialog';
import { resolveWithSourceSync } from '../src/app/resolveWithSourceSync';

const handlers = new Map();
mock.module('electron', () => ({
  app: {}, safeStorage: {}, shell: {}, ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
}));
const calls: string[] = [];
let projects = [];
const engine = { ...await import('../src/main/remote-control.js') };
mock.module('../src/main/remote-control.js', () => ({
  ...engine,
  fetchRemoteSnapshot: async () => ({ ok: true, snapshot: { projects } }),
  checkoutRemoteSource: async ({ repoId }) => {
    calls.push(`clone ${repoId}`);
    return { ok: true, projectId: 'there' };
  },
  handoverPreflightRemote: async ({ projectId }) => {
    calls.push(`preflight ${projectId}`);
    return { ok: true };
  },
}));
mock.module('../src/main/machine-tools.js', () => ({ remoteThreadSpawner: () => null }));
const { registerRemoteIpc } = await import('../src/main/ipc/remote-ipc.js');
const { registerCloudIpc } = await import('../src/main/ipc/cloud-ipc.js');
const { projectRepoIds } = registerRemoteIpc({ getRemoteControlReady: async () => {} });
registerCloudIpc({
  getDurangoWebUrl: () => new URL('https://example.invalid'),
  readRepositorySession: async () => ({ token: 'fixture' }),
});
const invoke = (name, input) => handlers.get(name)(null, input);
globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
globalThis.window = { orion: { publishToCloud: (input) => invoke('cloud:publish', input) } };
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'handover-sync-')));
const project = { id: 'here', name: 'example', path: root };
const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const repo = { id: 'fixture-repo', name: 'example' };
let failCreate = false;
globalThis.fetch = async (url, options) => {
  const route = new URL(url).pathname;
  if (route === '/api/git/repos') {
    calls.push('create');
    if (failCreate) return Response.json({ error: 'Name taken' }, { status: 409 });
    return Response.json({ repo });
  }
  if (route === '/api/git/repos/fixture-repo') return Response.json({ repo, refs: [] });
  if (route.endsWith('/push/prepare')) {
    const [commit] = JSON.parse(options.body).manifestCommits;
    const put = 'https://example.invalid/put';
    return Response.json({ packPutUrl: put, packIdxPutUrl: put, manifestPutUrls: { [commit]: put } });
  }
  if (route === '/put') return new Response();
  if (route.endsWith('/push/complete')) {
    calls.push('push');
    return Response.json({ refs: JSON.parse(options.body).refUpdates });
  }
  throw new Error(`Unexpected request ${route}`);
};
const resolve = () => invoke('remote:handoverPreflight', { targetMachineId: 'host', project });
const run = (handover = true) => resolveWithSourceSync({
  localProject: project, machineName: 'host', handover, isCurrent: () => true,
  resolve: handover ? resolve : () => invoke('remote:resolveProject', { machineId: 'host', project }),
});
const answer = async (confirm: boolean) => {
  for (let i = 0; i < 200 && !useConfirmDialog.getState().queue.length; i++) await Bun.sleep(10);
  const dialog = useConfirmDialog.getState().queue[0]?.options;
  assert.equal(dialog?.testId, 'handover-source-sync');
  assert.equal(dialog.detail, root);
  useConfirmDialog.getState().settle(confirm);
  return dialog;
};
try {
  await fs.writeFile(path.join(root, 'README.md'), 'hello');
  await fs.writeFile(path.join(root, '.env'), 'fixture');
  await projectRepoIds([project]); // Prime the five-minute cache with a miss.
  projects = [{ id: 'matched', name: project.name }];
  assert.equal((await run(false))?.projectId, 'matched');
  projects = [];
  const mismatched = await invoke('cloud:publish', {
    projectPath: root, handoverSync: { root: path.dirname(root), initialCommit: true },
  });
  assert.equal(mismatched.ok, false);
  const cancel = run();
  assert.match((await answer(false)).description, /initial commit/);
  assert.equal((await cancel)?.cancelled, true);
  assert.deepEqual(calls, []);
  assert.deepEqual(await fs.readdir(root).then(files => files.sort()), ['.env', 'README.md']);

  failCreate = true;
  const failed = run(false);
  assert.equal((await answer(true)).confirmLabel, 'Sync and start');
  assert.equal((await failed)?.error, 'Name taken');
  assert.deepEqual(calls.splice(0), ['create']);
  assert.equal(git('ls-files'), '.gitignore\nREADME.md\ndurango.toml');

  failCreate = false;
  git('remote', 'add', 'origin', 'https://example.invalid/original.git');
  await fs.writeFile(path.join(root, 'README.md'), 'uncommitted');
  const move = run();
  assert.match((await answer(true)).description, /local branches/);
  const moved = await move;
  assert.equal(moved?.projectId, 'there', moved?.error);
  assert.deepEqual(calls.splice(0), ['create', 'push', 'clone fixture-repo', 'preflight there']);
  assert.equal(git('remote', 'get-url', 'origin'), 'https://example.invalid/original.git');
  assert.equal(git('show', 'HEAD:README.md'), 'hello');
  assert.equal((await projectRepoIds([project])).get(root), repo.id);
  projects = [{ id: 'already-there', repoId: repo.id }];
  assert.equal((await run(false))?.projectId, 'already-there');
  assert.deepEqual(calls, []);
  assert.equal(useConfirmDialog.getState().queue.length, 0);

  // An existing Git repository without durango.toml gets one committed cleanly
  // during cloud:publish while keeping staged and unstaged edits intact.
  const existingRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'handover-sync-existing-')));
  const gitExisting = (...args: string[]) => execFileSync('git', ['-C', existingRoot, ...args], { encoding: 'utf8' }).trim();
  try {
    gitExisting('init', '-b', 'main');
    gitExisting('config', 'user.name', 'Test User');
    gitExisting('config', 'user.email', 'test@example.com');
    await fs.writeFile(path.join(existingRoot, 'README.md'), 'v1');
    gitExisting('add', 'README.md');
    gitExisting('commit', '-m', 'Initial');
    await fs.writeFile(path.join(existingRoot, 'staged.txt'), 'staged');
    gitExisting('add', 'staged.txt');
    await fs.writeFile(path.join(existingRoot, 'README.md'), 'dirty');

    const publishedExisting = await invoke('cloud:publish', { projectPath: existingRoot });
    assert.equal(publishedExisting.ok, true, publishedExisting.error);
    assert.equal(gitExisting('show', '--name-only', '--pretty=format:', 'HEAD').trim(), 'durango.toml');
    assert.equal(gitExisting('show', 'HEAD:README.md'), 'v1');
    assert.equal(gitExisting('diff', '--cached', '--name-only'), 'staged.txt');
    assert.equal(gitExisting('diff', '--name-only'), 'README.md');
  } finally {
    await fs.rm(existingRoot, { recursive: true, force: true });
  }
  console.log('Handover Source sync passed');
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
