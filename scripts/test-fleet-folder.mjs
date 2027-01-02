import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { captureFleetFolder, restoreFleetFolder, removeFleetFolder } from '../src/main/fleet/folder.js';
import { MiB } from '../src/main/fleet/policy.js';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-folder-')));
const source = path.join(tmp, 'input');
const destination = path.join(tmp, 'checkout');
const input = name => path.join(source, name);
const output = name => path.join(destination, name);
const missing = file => assert.rejects(fs.lstat(file), { code: 'ENOENT' });

try {
  await fs.mkdir(source);
  const blank = await captureFleetFolder(source);
  assert.deepEqual(blank.entries, []);
  assert.deepEqual(await fs.readdir(source), []);
  await restoreFleetFolder(destination, blank);
  assert.deepEqual(await fs.readdir(destination), []);
  await removeFleetFolder(destination);
  for (const dir of ['empty', 'sub', 'node_modules', '.git', '.durango', 'scratch', '.ssh']) {
    await fs.mkdir(input(dir));
  }
  for (const file of [
    '.env', '.env.local', '.dev.vars', '.git/config', '.ssh/key', '.durango/metadata', 'credentials.json',
    'ignored.log', 'scratch/nested', 'node_modules/dep', 'sub/token.txt', 'sub/id_rsa', 'sub/key.pem',
  ]) await fs.writeFile(input(file), 'excluded');
  await fs.writeFile(input('.gitignore'), '*.log\nscratch/\n');
  await fs.writeFile(input('sub/.gitignore'), '!include.log\n');
  await fs.writeFile(input('sub/include.log'), 'include');
  await fs.writeFile(input('zero'), '');
  await fs.writeFile(input('run me'), 'echo hi', { mode: 0o755 });
  const bytes = Buffer.concat([Buffer.alloc(MiB, 31), Buffer.from([255, 0, 7])]);
  await fs.writeFile(input('sub/scene.bin'), bytes);
  const snapshot = JSON.parse(JSON.stringify(await captureFleetFolder(source)));
  assert.equal(snapshot.folder, true);
  assert.equal(snapshot.version, 1);
  assert.match(snapshot.treeOid, /^[0-9a-f]{64}$/);
  assert.equal(snapshot.treeOid, (await captureFleetFolder(source)).treeOid);
  assert.deepEqual(snapshot.entries.map(file => file.path), [
    'empty', 'run me', 'sub', 'sub/include.log', 'sub/scene.bin', 'zero',
  ]);
  assert.equal(snapshot.entries.find(file => file.path === 'sub/scene.bin').chunks.length, 2);
  await fs.writeFile(input('sub/scene.bin'), 'later edits');
  assert.notEqual(snapshot.treeOid, (await captureFleetFolder(source)).treeOid);
  assert.deepEqual(await restoreFleetFolder(destination, snapshot), { root: destination, treeOid: snapshot.treeOid });
  assert.deepEqual(await fs.readFile(output('sub/scene.bin')), bytes);
  assert.equal((await fs.stat(output('zero'))).size, 0);
  assert.ok((await fs.stat(output('empty'))).isDirectory());
  assert.equal(await fs.readFile(output('sub/include.log'), 'utf8'), 'include');
  assert.deepEqual((await fs.readdir(destination)).sort(), ['empty', 'run me', 'sub', 'zero']);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(output('run me'))).mode & 0o777, 0o700);
    assert.equal((await fs.stat(output('zero'))).mode & 0o777, 0o600);
  }
  assert.equal((await captureFleetFolder(destination)).treeOid, snapshot.treeOid);
  await assert.rejects(restoreFleetFolder(destination, blank), { code: 'EEXIST' });
  await assert.rejects(removeFleetFolder(source), /unrecognized/);
  const saved = path.join(tmp, 'saved');
  await fs.rename(destination, saved);
  await fs.mkdir(destination);
  await fs.writeFile(output('untouched'), 'keep');
  await assert.rejects(removeFleetFolder(destination), /unrecognized/);
  assert.equal(await fs.readFile(output('untouched'), 'utf8'), 'keep');
  await fs.rm(destination, { recursive: true });
  await fs.rename(saved, destination);
  await removeFleetFolder(destination);
  await removeFleetFolder(destination);
  await missing(destination);

  // A manifest cannot escape, alias or inject metadata into the new tree.
  const file = { path: 'input', mode: 'file', size: 0, chunks: [] };
  for (const name of ['a/../b', '/abs', 'C:/x', 'a\\b', '.git/config', 'node_modules', 'secrets.toml', '.env', 'aux', 'x ']) {
    await assert.rejects(restoreFleetFolder(destination, { ...blank, entries: [{ ...file, path: name }] }), /Unsafe/);
  }
  for (const entries of [
    [file, file],
    [{ ...file, path: 'Input' }, file],
    [{ ...file, path: 'missing-parent/file' }],
    [{ ...file, mode: 'symlink' }],
    [{ ...file, size: 513 * MiB }],
    [{ ...file, size: 1, chunks: ['non-base64'] }],
    [{ ...file, size: 1, chunks: [gzipSync(Buffer.alloc(MiB)).toString('base64')] }],
  ]) {
    await assert.rejects(restoreFleetFolder(destination, { ...blank, entries }));
    await missing(destination);
  }
  await assert.rejects(restoreFleetFolder(destination, { ...snapshot, treeOid: 'a'.repeat(64) }), /tree mismatch/);
  await missing(destination);
  assert.deepEqual(await fs.readdir(tmp), ['input']);

  await fs.symlink(source, input('link'), 'junction');
  await assert.rejects(captureFleetFolder(source), /Unsupported/);
  await assert.rejects(captureFleetFolder(input('link') + path.sep), /regular input folder/);
  await fs.unlink(input('link'));
  await fs.link(input('zero'), input('hardlink'));
  await assert.rejects(captureFleetFolder(source), /Unsupported/);
  await fs.unlink(input('hardlink'));
  await fs.writeFile(input('unsafe'), Buffer.concat([
    Buffer.alloc(MiB - 10, 32), Buffer.from(['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ')),
  ]));
  await assert.rejects(captureFleetFolder(source), /secret/);
  await fs.unlink(input('unsafe'));
  if (process.platform !== 'win32') {
    await fs.writeFile(input('large'), '');
    await fs.truncate(input('large'), 513 * MiB);
    await assert.rejects(captureFleetFolder(source), /oversized/);
    await fs.unlink(input('large'));
  }

  // Explicit subdirectories of a repository retain the parent's ignore rules.
  const repo = path.join(tmp, 'repo');
  execFileSync('git', ['init', '--quiet', '--template=', repo], { cwd: tmp });
  await fs.mkdir(path.join(repo, 'inputs'));
  await fs.writeFile(path.join(repo, '.gitignore'), '/inputs/excluded\n');
  await fs.writeFile(path.join(repo, 'inputs/excluded'), 'ignored');
  await fs.writeFile(path.join(repo, 'inputs/included'), 'keep');
  assert.deepEqual((await captureFleetFolder(path.join(repo, 'inputs'))).entries.map(entry => entry.path), ['included']);
  console.log('Fleet folder capture, ignore handling, integrity, size limits and ownership checks passed.');
} finally {
  await fs.rm(tmp, { recursive: true, force: true });
}
