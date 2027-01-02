import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureFleetSnapshot, removeFleetWorkspace, restoreFleetSnapshot } from '../src/main/fleet/snapshot.js';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-test-')));
const git = (cwd, ...args) => execFileSync('git', [
  '-c', 'user.name=Fleet Test', '-c', 'user.email=fleet@example.com', '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', ...args,
], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function write(root, file, data) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data);
}
const commit = (root, message) => {
  git(root, 'add', '-A');
  git(root, 'commit', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
};
function state(root) {
  return {
    head: git(root, 'rev-parse', 'HEAD'),
    branch: git(root, 'branch', '--show-current'),
    index: fs.readFileSync(path.join(root, '.git/index')),
    diff: git(root, 'diff', '--binary'),
    refs: git(root, 'show-ref'),
    worktrees: git(root, 'worktree', 'list', '--porcelain'),
  };
}

try {
  const origin = path.join(temp, 'origin');
  const worker = path.join(temp, 'worker');
  const source = path.join(temp, 'source');
  const destination = path.join(temp, 'fleet', 'job');
  git(temp, 'init', '-b', 'main', origin);
  write(origin, 'edit', 'original');
  write(origin, 'delete', 'gone');
  write(origin, 'mode', 'script');
  write(origin, '.env.example', 'template');
  write(origin, 'api/secrets/route.js', 'route');
  write(origin, 'dir/child', 'child');
  write(origin, 'file', 'file');
  write(origin, '.gitignore', 'ignored/\n*.ignore\n');
  const initial = commit(origin, 'initial');
  const clean = await captureFleetSnapshot(origin);
  assert.equal(clean.baseOid, initial);
  assert.equal(clean.treeOid, git(origin, 'rev-parse', 'HEAD^{tree}'));
  assert.deepEqual(clean.changedPaths, []);
  git(temp, 'clone', origin, worker);
  write(worker, 'edit', 'worker staged');
  git(worker, 'add', 'edit');
  write(worker, 'edit', 'worker unstaged');
  write(worker, 'local', 'worker only');
  const beforeWorker = state(worker);

  write(origin, 'from-main', 'exact base');
  const baseOid = commit(origin, 'newer main');
  const main = await captureFleetSnapshot(origin);
  git(temp, 'clone', origin, source);
  git(source, 'switch', '-c', 'topic');
  write(source, 'committed', 'unpushed');
  write(source, 'delete', 'intermediate');
  const headOid = commit(source, 'local');
  write(source, 'edit', 'staged');
  write(source, 'staged', 'staged only');
  git(source, 'add', 'edit', 'staged');
  write(source, 'edit', 'effective');
  fs.unlinkSync(path.join(source, 'delete'));
  if (process.platform !== 'win32') fs.chmodSync(path.join(source, 'mode'), 0o755);
  const binary = Buffer.from([0, 1, 255, 10, 13, 0]);
  write(source, 'new/café file', binary);
  for (const file of ['ignored/file', 'test.ignore', '.env', 'new/.env.local', '.durango/ws.env', '.dev.vars', 'id_rsa', 'auth.pem', 'secrets.json']) {
    write(source, file, 'excluded');
  }
  const beforeSource = state(source);
  const wire = JSON.stringify(await captureFleetSnapshot(source));
  assert.ok(!wire.includes(temp));
  const snapshot = JSON.parse(wire);
  const paths = ['committed', 'delete', 'edit', 'new/café file', 'staged'];
  if (process.platform !== 'win32') paths.splice(3, 0, 'mode');
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.baseOid, baseOid);
  assert.equal(snapshot.headOid, headOid);
  assert.deepEqual(snapshot.changedPaths, paths);
  assert.deepEqual((await captureFleetSnapshot(source, { baseOid: headOid })).changedPaths, paths.slice(1));
  assert.deepEqual(state(source), beforeSource);
  assert.throws(() => git(source, 'cat-file', '-e', snapshot.treeOid));
  write(source, 'edit', 'after capture');

  // Worker lacks both the clean base and the unpushed commit. Fetch the
  // pinned commit only, even when origin has moved on again.
  write(origin, 'from-main', 'later main');
  commit(origin, 'later');
  assert.throws(() => git(worker, 'cat-file', '-e', baseOid));
  assert.deepEqual(await restoreFleetSnapshot(worker, destination, main), { root: destination, treeOid: main.treeOid });
  assert.equal(git(destination, 'rev-parse', 'HEAD'), baseOid);
  assert.equal(git(destination, 'status', '--porcelain'), '');
  assert.equal(fs.readFileSync(path.join(destination, 'from-main'), 'utf8'), 'exact base');
  await removeFleetWorkspace(worker, destination);
  assert.deepEqual(state(worker), beforeWorker);

  await restoreFleetSnapshot(worker, destination, snapshot);
  assert.equal(git(destination, 'rev-parse', 'HEAD'), baseOid);
  assert.equal(git(destination, 'branch', '--show-current'), '');
  assert.equal(git(destination, 'write-tree'), snapshot.treeOid);
  assert.deepEqual(git(destination, '-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-only', 'HEAD').split('\n'), paths);
  assert.equal(git(destination, 'diff'), '');
  assert.equal(fs.readFileSync(path.join(destination, 'edit'), 'utf8'), 'effective');
  assert.equal(fs.readFileSync(path.join(destination, 'committed'), 'utf8'), 'unpushed');
  assert.deepEqual(fs.readFileSync(path.join(destination, 'new/café file')), binary);
  assert.ok(!fs.existsSync(path.join(destination, 'delete')));
  if (process.platform !== 'win32') assert.ok(fs.statSync(path.join(destination, 'mode')).mode & 0o100);
  assert.deepEqual((await captureFleetSnapshot(destination, { baseOid })).changedPaths, paths);
  await assert.rejects(restoreFleetSnapshot(worker, destination, main), /EEXIST/);
  await assert.rejects(removeFleetWorkspace(source, destination), /Refusing/);
  await assert.rejects(removeFleetWorkspace(worker, worker), /Refusing/);
  if (process.platform !== 'win32') {
    const alias = path.join(temp, 'alias');
    fs.symlinkSync(destination, alias);
    await assert.rejects(removeFleetWorkspace(worker, alias), /Refusing/);
  }
  await assert.rejects(removeFleetWorkspace(worker, path.join(destination, 'new')), /root/);
  write(destination, 'extra', 'job output');
  await removeFleetWorkspace(worker, destination);
  assert.ok(!fs.existsSync(destination));
  assert.deepEqual(state(worker), beforeWorker);

  // Stage a directory-to-file flip and leave the opposite flip unstaged.
  git(source, 'rm', '-r', 'dir');
  write(source, 'dir', '');
  git(source, 'add', 'dir');
  fs.unlinkSync(path.join(source, 'file'));
  write(source, 'file/child', 'replacement');
  git(source, 'add', '--intent-to-add', 'file/child');
  const flipped = await captureFleetSnapshot(source);
  await restoreFleetSnapshot(worker, destination, flipped);
  assert.equal(fs.readFileSync(path.join(destination, 'dir'), 'utf8'), '');
  assert.equal(fs.readFileSync(path.join(destination, 'file/child'), 'utf8'), 'replacement');
  await removeFleetWorkspace(worker, destination);

  const ordinary = path.join(temp, 'ordinary');
  git(worker, 'worktree', 'add', '--detach', ordinary, initial);
  await assert.rejects(removeFleetWorkspace(worker, ordinary), /Refusing/);
  git(worker, 'worktree', 'remove', ordinary);
  await assert.rejects(restoreFleetSnapshot(worker, 'relative', main), /absolute/);
  const empty = path.join(temp, 'empty');
  fs.mkdirSync(empty);
  await assert.rejects(restoreFleetSnapshot(worker, empty, main), /EEXIST/);
  assert.ok(fs.existsSync(empty));

  const reject = async (bad, pattern) => {
    await assert.rejects(restoreFleetSnapshot(worker, destination, bad), pattern);
    assert.ok(!fs.existsSync(destination));
    assert.deepEqual(state(worker), beforeWorker);
  };
  await reject({ ...main, treeOid: clean.treeOid }, /mismatch/);
  await reject({ ...snapshot, treeOid: main.treeOid }, /mismatch/);
  await reject({ ...snapshot, baseOid: '--help' }, /object ID/);
  await reject({ ...main, baseOid: 'f'.repeat(40) }, /fetch failed/);
  await reject({ ...snapshot, changedPaths: [] }, /Invalid/);
  const bad = structuredClone(snapshot);
  bad.deltas[0] = bad.deltas.at(-1);
  await reject(bad, /mismatch/);
  for (const file of ['../escape', '.git/config', '/absolute', 'C:\\escape', '.env.local', '.durango/token']) {
    await reject({ ...main, changedPaths: [file], deltas: [snapshot.deltas[0]] }, /Unsafe|Sensitive/);
  }
  await reject({ ...main, changedPaths: ['missing'], deltas: [null] }, /mismatch/);
  await reject({ ...main, padding: 'x'.repeat(64 * 1024 * 1024) }, /64 MiB/);

  // Failure cases must never degrade into partial captures.
  write(source, 'suspicious', ['-----BEGIN', 'PRIVATE KEY-----'].join(' '));
  await assert.rejects(captureFleetSnapshot(source), /secret/);
  write(source, 'suspicious', 'API_KEY=' + 'x'.repeat(20));
  await assert.rejects(captureFleetSnapshot(source), /secret/);
  fs.unlinkSync(path.join(source, 'suspicious'));
  git(source, 'add', '-f', '.env');
  await assert.rejects(captureFleetSnapshot(source), /Sensitive/);
  git(source, 'reset', '--', '.env');
  git(source, 'update-index', '--assume-unchanged', 'edit');
  await assert.rejects(captureFleetSnapshot(source), /index/);
  git(source, 'update-index', '--no-assume-unchanged', 'edit');
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(worker, 'edit'), path.join(source, 'link'));
    await assert.rejects(captureFleetSnapshot(source), /Unsupported/);
    fs.unlinkSync(path.join(source, 'link'));
    execFileSync('mkfifo', [path.join(source, 'fifo')]);
    await assert.rejects(captureFleetSnapshot(source), /Unsupported/);
    fs.unlinkSync(path.join(source, 'fifo'));
  }
  git(source, 'init', 'nested');
  await assert.rejects(captureFleetSnapshot(source), /Unsafe/);
  console.log('Fleet snapshot tests passed');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
