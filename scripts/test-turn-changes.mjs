import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureTurnSnapshot, parseTreeDiff, parseTreePatches, summarizeChangedFiles } from '../src/main/turn-changes.js';
import { clearTurnDiffs, readTurnDiff, removeTurnDiffs, setTurnDiffsDirectory, trimTurnDiffs } from '../src/main/turn-diffs.js';
import { emitAgentEvent } from '../src/main/events.js';
import { saveSecretRef } from '../src/main/secret-requests.js';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'turn-changes-test-')));
const diffs = path.join(temp, 'turn-diffs');
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
const lines = (count, word = 'line') => Array.from({ length: count }, (_, i) => `${word} ${i}\n`).join('');
let repos = 0;
const makeRepo = () => {
  const dir = path.join(temp, `repo-${(repos += 1)}`);
  fs.mkdirSync(dir);
  git(dir, 'init', '-b', 'main');
  write(dir, 'a.txt', lines(10));
  write(dir, 'b.txt', lines(10));
  write(dir, '.gitignore', 'ignored/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'init');
  return dir;
};
let threads = 0;
const begin = (projectPath, workspaces = []) => {
  const threadId = `t${(threads += 1)}`;
  return captureTurnSnapshot({ threadId, projectPath, listWorkspaces: () => ({ workspaces: workspaces.filter((w) => fs.existsSync(w.path)) }) });
};
const short = (files) => files.map((f) => `${f.workspace ? `${f.workspace}:` : ''}${f.path} ${f.status} +${f.additions} -${f.deletions}`);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (await check()) return;
  assert.fail('timed out');
};
/** The changed lines saved for one reported file. */
const changed = async (files, name) => {
  const file = files.find((candidate) => candidate.path === name);
  const result = await readTurnDiff({ ids: [file.diff], root: file.root, path: file.path });
  assert.equal(result.ok, true, result.error);
  return result.patches.map(({ patch }) => patch).join('').split('\n').filter((line) => /^[+-](?![+-]{2} )/.test(line));
};
const command = (threadId, detail, status = 'running') =>
  emitAgentEvent(null, { runId: 'r', threadId, type: 'activity', activity: { type: 'command', title: 'Shell', detail, status } });

const tests = {
  'counts only what this turn changed, by any means': async () => {
    const dir = makeRepo();
    write(dir, 'a.txt', lines(10) + 'mine before\n');
    write(dir, 'old-untracked.txt', 'x\n');
    const turn = await begin(dir);
    fs.appendFileSync(path.join(dir, 'a.txt'), 'one more\n');
    write(dir, 'new/café file.txt', lines(3));
    write(dir, 'ignored/x.txt', 'x\n');
    fs.rmSync(path.join(dir, 'b.txt'));
    assert.deepEqual(short(await summarizeChangedFiles(turn)), ['a.txt modified +1 -0', 'b.txt deleted +0 -10', 'new/café file.txt added +3 -0']);
  },
  'an unchanged or reverted folder reports nothing': async () => {
    const dir = makeRepo();
    const turn = await begin(dir);
    write(dir, 'a.txt', 'changed\n');
    write(dir, 'a.txt', lines(10));
    assert.deepEqual(await summarizeChangedFiles(turn), []);
  },
  'keeps files the agent committed': async () => {
    const dir = makeRepo();
    const turn = await begin(dir);
    write(dir, 'a.txt', lines(12));
    git(dir, 'commit', '-am', 'mine');
    write(dir, 'c.txt', 'c\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--amend', '-m', 'mine too');
    assert.deepEqual(short(await summarizeChangedFiles(turn)), ['a.txt modified +2 -0', 'c.txt added +1 -0']);
  },
  'leaves out changes pulled from elsewhere': async () => {
    const origin = makeRepo();
    const dir = path.join(temp, 'clone');
    execFileSync('git', ['clone', '-q', origin, dir], { env });
    const turn = await begin(dir);
    write(dir, 'a.txt', lines(11));
    git(dir, 'commit', '-am', 'mine');
    write(origin, 'theirs.txt', lines(50));
    git(origin, 'add', '-A');
    git(origin, 'commit', '-m', 'theirs');
    git(dir, 'pull', '--rebase');
    write(dir, 'after.txt', 'x\n');
    assert.deepEqual(short(await summarizeChangedFiles(turn)), ['a.txt modified +1 -0', 'after.txt added +1 -0']);
  },
  'switching branches is not a change': async () => {
    const dir = makeRepo();
    git(dir, 'checkout', '-b', 'other');
    write(dir, 'other.txt', lines(20));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'other');
    git(dir, 'checkout', 'main');
    const turn = await begin(dir);
    git(dir, 'checkout', 'other');
    assert.deepEqual(await summarizeChangedFiles(turn), []);
  },
  'follows a workspace made, landed and removed during the turn': async () => {
    const dir = makeRepo();
    const ws = path.join(temp, 'ws-landed');
    const workspaces = [];
    const turn = await begin(dir, workspaces);
    git(dir, 'worktree', 'add', '--detach', ws);
    workspaces.push({ path: ws, name: 'fix-it', repo: dir });
    write(ws, 'a.txt', lines(14));
    write(ws, 'n.txt', lines(2));
    command(turn.threadId, 'durango-code change create');
    await until(async () => turn.roots.get(ws)?.files().size === 2);
    git(dir, 'worktree', 'remove', '--force', ws);
    assert.deepEqual(short(await summarizeChangedFiles(turn)), ['fix-it:a.txt modified +4 -0', 'fix-it:n.txt added +2 -0']);
  },
  'landing and carrying on adds up': async () => {
    const dir = makeRepo();
    const ws = path.join(temp, 'ws-more');
    git(dir, 'worktree', 'add', '--detach', ws);
    const turn = await begin(dir, [{ path: ws, name: 'w', repo: dir }]);
    await until(() => turn.roots.has(ws));
    write(ws, 'a.txt', lines(11));
    command(turn.threadId, 'durango-code land');
    await until(() => turn.roots.get(ws).files().size === 1);
    // What landing does: main gets this change and others, the workspace moves there.
    write(dir, 'a.txt', lines(11));
    write(dir, 'theirs.txt', lines(9));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'landed');
    git(ws, 'reset', '--hard', git(dir, 'rev-parse', 'HEAD'));
    await turn.update();
    fs.appendFileSync(path.join(ws, 'a.txt'), 'later\n');
    const files = (await summarizeChangedFiles(turn)).filter((file) => file.workspace);
    assert.deepEqual(short(files), ['w:a.txt modified +2 -0']);
  },
  'never touches the repository': async () => {
    const dir = makeRepo();
    write(dir, 'a.txt', 'staged\n');
    git(dir, 'add', 'a.txt');
    write(dir, 'u.txt', 'untracked\n');
    const state = () => [git(dir, 'status', '--porcelain'), git(dir, 'count-objects', '-v'), git(dir, 'diff', '--cached')].join('\n');
    const index = () => fs.readFileSync(path.join(dir, '.git/index')).toString('hex');
    const [before, indexBefore] = [state(), index()];
    const turn = await begin(dir);
    await summarizeChangedFiles(turn);
    assert.equal(index(), indexBefore);
    assert.equal(state(), before);
  },
  'two threads in one folder do not both report a file': async () => {
    const dir = makeRepo();
    const [one, two] = [await begin(dir), await begin(dir)];
    write(dir, 'a.txt', lines(11));
    assert.deepEqual(short(await summarizeChangedFiles(one)), ['a.txt modified +1 -0']);
    write(dir, 'b.txt', lines(12));
    assert.deepEqual(short(await summarizeChangedFiles(two)), ['b.txt modified +2 -0']);
  },
  'a file tool proves the file is this turn\'s': async () => {
    const dir = makeRepo();
    const [one, two] = [await begin(dir), await begin(dir)];
    write(dir, 'a.txt', lines(11));
    await one.finish();
    const files = await two.finish({ toolWrittenPaths: new Set([path.join(dir, 'a.txt')]) });
    assert.deepEqual(short(files), ['a.txt modified +1 -0']);
    one.dispose();
    two.dispose();
  },
  'the next turn counts from the end of the last': async () => {
    const dir = makeRepo();
    const turn = await begin(dir);
    write(dir, 'a.txt', lines(11));
    assert.equal((await turn.finish()).length, 1);
    write(dir, 'b.txt', lines(13));
    assert.deepEqual(short(await turn.finish()), ['b.txt modified +3 -0']);
    turn.dispose();
  },
  'renames, binary files, large files and a repository without commits': async () => {
    const dir = makeRepo();
    const turn = await begin(dir);
    fs.renameSync(path.join(dir, 'a.txt'), path.join(dir, 'moved.txt'));
    fs.writeFileSync(path.join(dir, 'x.bin'), Buffer.from([0, 1, 2, 0]));
    fs.writeFileSync(path.join(dir, 'huge.dat'), Buffer.alloc(6 * 1024 * 1024));
    assert.deepEqual(short(await summarizeChangedFiles(turn)), ['moved.txt renamed +0 -0', 'x.bin added +0 -0']);
    const empty = path.join(temp, 'empty');
    fs.mkdirSync(empty);
    git(empty, 'init');
    const first = await begin(empty);
    write(empty, 'one.txt', 'x\n');
    assert.deepEqual(short(await summarizeChangedFiles(first)), ['one.txt added +1 -0']);
  },
  'no repository, no project and a missing snapshot give an empty list': async () => {
    const plain = path.join(temp, 'plain');
    fs.mkdirSync(plain);
    assert.deepEqual(await summarizeChangedFiles(begin(plain)), []);
    assert.deepEqual(await summarizeChangedFiles(begin(undefined)), []);
    assert.deepEqual(await summarizeChangedFiles(null), []);
    assert.deepEqual([...parseTreeDiff('')], []);
  },
  'saves each file\'s own changed lines': async () => {
    const dir = makeRepo();
    write(dir, 'swap', 'file\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'more');
    const turn = await begin(dir);
    write(dir, 'a.txt', lines(10).replace('line 4\n', 'diff --git a/x b/x\n'));
    git(dir, 'commit', '-am', 'mine');
    fs.renameSync(path.join(dir, 'b.txt'), path.join(dir, 'moved é.txt'));
    fs.rmSync(path.join(dir, 'swap'));
    fs.symlinkSync('a.txt', path.join(dir, 'swap'));
    fs.writeFileSync(path.join(dir, 'x.bin'), Buffer.from([0, 1, 2, 0]));
    write(dir, 'z last.txt', 'z\rdiff --git a b\n');
    const files = await summarizeChangedFiles(turn);
    assert.deepEqual(await changed(files, 'a.txt'), ['-line 4', '+diff --git a/x b/x']);
    assert.deepEqual(await changed(files, 'swap'), ['-file', '+a.txt']);
    assert.deepEqual(await changed(files, 'z last.txt'), ['+z\rdiff --git a b']);
    assert.deepEqual(await changed(files, 'x.bin'), []);
    const { patches } = await readTurnDiff({ ids: [files[0].diff], root: dir, path: 'moved é.txt' });
    assert.match(patches[0].patch, /^rename from b\.txt$/m);
  },
  'saves changes of removed workspaces and leaves out pulled ones': async () => {
    const dir = makeRepo();
    const ws = path.join(temp, 'ws-diff');
    git(dir, 'worktree', 'add', '--detach', ws);
    const turn = await begin(dir, [{ path: ws, name: 'w', repo: dir }]);
    await until(() => turn.roots.has(ws));
    write(ws, 'a.txt', `${lines(10)}mine\n`);
    await turn.update();
    write(dir, 'a.txt', `theirs\n${lines(10)}mine\n`);
    git(dir, 'commit', '-am', 'landed');
    git(ws, 'reset', '--hard', git(dir, 'rev-parse', 'HEAD'));
    await turn.update();
    fs.appendFileSync(path.join(ws, 'a.txt'), 'later\n');
    await turn.update();
    git(dir, 'worktree', 'remove', '--force', ws);
    const files = (await summarizeChangedFiles(turn)).filter((file) => file.workspace);
    assert.deepEqual(await changed(files, 'a.txt'), ['+mine', '+later']);
  },
  'long changes are cut, deleted threads and old turns are dropped': async () => {
    const dir = makeRepo();
    const run = async (text) => {
      const turn = await begin(dir);
      write(dir, 'a.txt', text);
      const [file] = await summarizeChangedFiles(turn);
      const read = () => readTurnDiff({ ids: [file.diff], root: file.root, path: file.path });
      return { threadId: turn.threadId, first: await read(), read, saved: path.join(diffs, `${file.diff}.json.gz`) };
    };
    saveSecretRef('sk-test-abcdef123456', 't');
    assert.doesNotMatch((await run('key = sk-test-abcdef123456\n')).first.patches[0].patch, /abcdef123456/);
    const long = await run(lines(40_000));
    assert.equal(long.first.patches[0].cut, true);
    assert.ok(long.first.patches[0].patch.length <= 200_000 && long.first.patches[0].patch.endsWith('\n'));
    const [one, two] = [await run('one\n'), await run('two\n')];
    await removeTurnDiffs([one.threadId]);
    assert.equal((await one.read()).ok, false);
    assert.equal((await two.read()).ok, true);
    fs.utimesSync(long.saved, new Date(0), new Date(0));
    await trimTurnDiffs();
    assert.deepEqual([fs.existsSync(long.saved), fs.existsSync(two.saved)], [false, true]);
    await trimTurnDiffs({ keepBytes: 0 });
    assert.equal(fs.existsSync(two.saved), false);
    assert.equal((await readTurnDiff({ ids: ['../../a', 7], root: dir, path: 'a.txt' })).ok, false);
    await clearTurnDiffs();
    assert.equal(fs.existsSync(diffs), false);
  },
  'never puts changes under another file\'s name': () => {
    const raw = ':100644 100644 a b M\0one\0:100644 100644 a b M\0two\0\0';
    const patch = (name) => `diff --git a/${name} b/${name}\n@@ -1 +1 @@\n-a\n+b\n`;
    assert.deepEqual([...parseTreePatches(raw + patch('one') + patch('two')).keys()], ['one', 'two']);
    assert.equal(parseTreePatches(raw + patch('one')).size, 0);
    assert.deepEqual([...parseTreePatches(raw + patch('one') + patch('two'), { cut: true }).keys()], ['one']);
  },
  'handles many untracked files with bounded concurrent lstat in order': async () => {
    const dir = makeRepo();
    const turn = await begin(dir);
    const total = 80;
    for (let i = 0; i < total; i += 1) {
      write(dir, `batch/file-${String(i).padStart(3, '0')}.txt`, `entry ${i}\n`);
    }
    fs.writeFileSync(path.join(dir, 'batch/too-big.dat'), Buffer.alloc(6 * 1024 * 1024));
    fs.symlinkSync('file-000.txt', path.join(dir, 'batch/link.txt'));
    const files = await summarizeChangedFiles(turn);
    const expected = [
      ...Array.from({ length: total }, (_, i) => `batch/file-${String(i).padStart(3, '0')}.txt added +1 -0`),
      'batch/link.txt added +1 -0',
    ];
    assert.deepEqual(short(files), expected);
  },
  'removes its temporary files': async () => {
    await until(() => {
      const mine = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(`durango-turn-changes-${process.pid}-`));
      return mine.every((name) => fs.readdirSync(path.join(os.tmpdir(), name)).length === 0);
    });
  },
};

setTurnDiffsDirectory(() => diffs);
let failed = 0;
for (const [name, run] of Object.entries(tests)) {
  try {
    await run();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok - ${name}\n`, error);
  }
}
fs.rmSync(temp, { recursive: true, force: true });
console.log(failed ? `${failed} test(s) failed` : 'Turn change checks passed.');
process.exit(failed ? 1 : 0);
