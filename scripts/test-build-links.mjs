import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildOpenLinkId, createBuildOpenLinks, openBuildProject } from '../src/main/build-links.js';

const id = 'project_0123456789abcdefghij';
const link = 'orion://build/' + id;
const repo = { id: '0123456789abcdefghij', name: 'field-notes', cloneUrl: 'https://git.durango.sh/ada/field-notes.git' };
const userId = 'user_ada';
const ok = (body) => ({ code: 0, json: { ok: true, ...body } });
const status = (overrides = {}) => ok({ project: { id, repo, ...overrides } });

assert.equal(buildOpenLinkId(link, 'orion'), id);
for (const value of [
  undefined, 3, {}, '', link + '?branch=main', link + '#tag', link + '/', link + '\n', link + '%2Ffoo',
  link + ' --help', link + ';rm', ' ' + link, link.replace('orion:', 'https:'), link.replace('build', 'build:443'),
  link.replace('build', 'build@elsewhere'), link.replace('build', 'site@build'), link.replace('build', 'build.other'),
  link.replace(id, '../' + id), link.replace(id, '--help'), link.replace(id, id.toUpperCase()),
  link.replace(id, 'project_'), link.replace(id, 'project_%30' + id.slice(9)),
]) assert.equal(buildOpenLinkId(value, 'orion'), null);

const events = [];
const sender = Object.assign(new EventEmitter(), { send: (...args) => events.push(args), isDestroyed: () => false });
let window;
const links = createBuildOpenLinks({ protocol: 'orion', getWindow: () => window });
const take = () => links.take(sender, async () => userId);
assert.equal(links.handle(link + '?cmd='), false);
assert.equal(await take(), null);
assert.equal(links.handle(link), true);
assert.equal(await take(), id);
assert.equal(await take(), null);
assert.equal(links.answer({}, id, true), null);
assert.equal(links.answer(sender, 'something-else', true), null);
assert.equal(links.answer(sender, id, false), null);
assert.equal(links.answer(sender, id, true), null);
window = { webContents: sender, isDestroyed: () => false, isMinimized: () => false, show() {}, focus() {} };
assert.equal(links.handle(link), true);
assert.deepEqual(events, [['build:openRequest']]);
assert.equal(await take(), id);
const confirmed = links.answer(sender, id, true);
assert.equal(confirmed.userId, userId);
confirmed.dispose();
assert.equal(links.answer(sender, id, true), null);
for (const signal of ['did-start-navigation', 'render-process-gone', 'destroyed']) {
  links.handle(link);
  assert.equal(await take(), id);
  sender.emit('did-start-navigation', { isMainFrame: false });
  sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  assert.equal(links.hasPending(), false);
  sender.emit(signal, { isMainFrame: true, isSameDocument: false });
  assert.equal(links.answer(sender, id, true), null);
  assert.equal(await take(), id);
  links.answer(sender, id, false);
  assert.equal(sender.listenerCount(signal), 0);
}
const second = 'project_abcdefghijklmnopqrst';
const lostEvents = ['did-start-navigation', 'render-process-gone', 'destroyed'];
const loseDocument = (event) => sender.emit(event, { isMainFrame: true, isSameDocument: false });
const assertClean = () => {
  for (const event of lostEvents) assert.equal(sender.listenerCount(event), 0, event);
};
for (const event of lostEvents) {
  // Main-frame navigation can reuse the same WebContents while the first
  // identity lookup is pending. An old result must not claim the new offer.
  const identity = Promise.withResolvers();
  links.handle(link);
  const stale = links.take(sender, () => identity.promise);
  assert.equal(links.answer(sender, id, true), null);
  loseDocument(event);
  assertClean();
  assert.equal(await take(), id);
  identity.resolve('old-account');
  assert.equal(await stale, null);
  const current = links.answer(sender, id, true);
  assert.equal(current.userId, userId);
  current.dispose();
  assertClean();
}
links.handle(link);
assert.equal(await links.take(sender, async () => { throw new Error('Account unavailable'); }), null);
assertClean();
assert.equal(await take(), id);
links.answer(sender, id, false);
links.handle(link);
assert.equal(await take(), id);
links.handle('orion://build/' + second);
assert.equal(await take(), null);
assert.equal(links.answer(sender, second, true), null);
links.answer(sender, id, false);
assert.equal(await take(), second);
links.answer(sender, second, false);

const scratch = await mkdtemp(path.join(tmpdir(), 'build-handoff-'));
const root = path.join(scratch, 'My Projects');
const source = path.join(scratch, 'origin');
const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(scratch, 'no-user-config'),
  },
}).trim();
const readRepoId = async (dir) => {
  try { return git(dir, 'config', '--local', '--get', 'orion.cloudrepoid'); } catch { return null; }
};

try {
  await mkdir(source);
  git(source, 'init', '-b', 'main');
  await writeFile(path.join(source, 'index.html'), '<main>Field notes</main>');
  git(source, 'add', 'index.html');
  git(source, '-c', 'user.name=Example', '-c', 'user.email=ada@example.com', 'commit', '-m', 'Initial app');
  const calls = [];
  const runCli = async (args) => {
    calls.push(args);
    if (args[1] === 'status') return status();
    assert.equal(args[1], 'clone');
    const dir = args[3];
    git(root, 'clone', '--quiet', '--no-hardlinks', source, dir);
    git(dir, 'config', 'orion.cloudrepoid', repo.id);
    return ok({ project: { id }, repoId: repo.id, path: dir });
  };
  const options = {
    projectId: id, userId, readUser: async () => userId, prepareCli: async () => true, readCliUser: async () => userId,
    runCli, findProject: async () => null, readRepoId, root: () => root,
  };
  for (const override of [
    { userId: null }, { projectId: '--bad' }, { readUser: async () => 'other' },
    { readCliUser: async () => 'other' }, { prepareCli: async () => false },
  ]) assert.equal((await openBuildProject({ ...options, ...override })).ok, false);
  assert.equal(calls.length, 0);
  for (const badStatus of [
    status({ id: 'project_abcdefghijklmnopqrst' }), status({ repo: { ...repo, id: '--flag' } }),
    status({ repo: { ...repo, cloneUrl: 'file:///tmp/elsewhere' } }), { code: 1, stderr: 'secret' },
  ]) {
    const result = await openBuildProject({ ...options, runCli: async () => badStatus });
    assert.equal(result.ok, false);
    assert(!result.error.includes('secret'));
  }
  const actual = path.join(root, repo.name);
  assert.deepEqual(await openBuildProject(options), { ok: true, projectId: id, name: repo.name, path: actual, reused: false });
  assert.deepEqual(calls, [['build', 'status', id, '--json'], ['build', 'clone', id, actual, '--json']]);
  assert.equal(await readFile(path.join(actual, 'index.html'), 'utf8'), '<main>Field notes</main>');
  git(actual, 'checkout', '-b', 'in-progress');
  await writeFile(path.join(actual, 'index.html'), 'draft');
  assert.equal((await openBuildProject(options)).reused, true);
  assert.equal((await openBuildProject({ ...options, findProject: async () => ({ path: actual }) })).reused, true);
  assert.equal(calls.filter((args) => args[1] === 'clone').length, 1);
  assert.equal(git(actual, 'branch', '--show-current'), 'in-progress');
  assert.equal(await readFile(path.join(actual, 'index.html'), 'utf8'), 'draft');
  assert.equal((await openBuildProject({ ...options, findProject: async () => ({ path: source }) })).ok, false);
  const symlinkDir = path.join(root, 'symlink');
  await symlink(actual, symlinkDir, 'junction');
  assert.equal((await openBuildProject({ ...options, findProject: async () => ({ path: symlinkDir }) })).ok, false);
  const nested = path.join(actual, 'nested');
  await mkdir(nested);
  await writeFile(path.join(nested, 'README'), 'This is not the checkout root.');
  assert.equal(await readRepoId(nested), repo.id);
  assert.equal((await openBuildProject({ ...options, findProject: async () => ({ path: nested }) })).ok, false);

  let activeUser = userId;
  const revoked = await openBuildProject({
    ...options, readUser: async () => activeUser,
    runCli: async () => { activeUser = 'other'; return status(); },
  });
  assert.equal(revoked.ok, false);
  const wrongClone = await openBuildProject({
    ...options, root: () => path.join(scratch, 'other'),
    runCli: async (args) => args[1] === 'status' ? status() : ok({ project: { id }, repoId: repo.id, path: actual }),
  });
  assert.equal(wrongClone.ok, false);

  // Resolve each async step manually. Even a CLI that reports success after
  // cancellation cannot publish an obsolete checkout to another document.
  for (const [phase, event, expectedClones] of [
    ['account', 'destroyed', 0],
    ['before-clone', 'did-start-navigation', 0],
    ['clone', 'render-process-gone', 1],
    ['final-account', 'did-start-navigation', 1],
  ]) {
    const paused = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const suspend = async (at, value) => {
      if (phase === at) {
        paused.resolve();
        await resume.promise;
      }
      return value;
    };
    links.handle(link);
    assert.equal(await take(), id);
    const request = links.answer(sender, id, true);
    sender.emit('did-start-navigation', { isMainFrame: false });
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    assert.equal(request.signal.aborted, false);
    let clones = 0;
    let credentials = 0;
    let preparations = 0;
    const checkout = openBuildProject({
      ...options,
      root: () => path.join(scratch, phase),
      signal: request.signal,
      readUser: () => suspend('account', userId),
      prepareCli: async () => { preparations += 1; return true; },
      readCliUser: () => {
        credentials += 1;
        return suspend(clones ? 'final-account' : credentials === 3 ? 'before-clone' : '', userId);
      },
      runCli: async (args, { signal }) => {
        assert.equal(signal, request.signal);
        if (args[1] !== 'clone') return status();
        clones += 1;
        return suspend('clone', await runCli(args));
      },
    });
    await Promise.race([paused.promise, checkout.then(() => assert.fail('Did not pause at ' + phase))]);
    links.handle('orion://build/' + second);
    loseDocument(event);
    assert.equal(request.signal.aborted, true);
    assertClean();
    assert.equal(await take(), second);
    resume.resolve();
    const result = await checkout;
    request.dispose();
    assert.equal(result.ok, false, phase);
    assert.match(result.error, /cancelled/);
    assert.equal(preparations, phase === 'account' ? 0 : 1);
    assert.equal(clones, expectedClones);
    assert.equal(links.answer(sender, id, true), null);
    links.answer(sender, second, false);
    assert.equal(links.hasPending(), false);
    assertClean();
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}

console.log('Build links, account checks, local clone, branch and draft preservation passed.');
