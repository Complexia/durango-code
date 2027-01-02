import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  cancelFleetProcess, fleetProcessStatus, readFleetLog, readFleetOutput, startFleetProcess,
} from '../src/main/fleet/supervisor.js';

const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-supervisor-'));
const cwd = path.join(fixture, 'checkout');
const dir = (name) => path.join(fixture, name);
const node = (source) => [process.execPath, '-e', source];
const spec = (source, config = {}) => ({ cwd, timeoutMs: 15000, argv: node(source), ...config });
const run = (name, config) => startFleetProcess(dir(name), config);
const eventually = async (fn, label) => {
  const end = Date.now() + 10000;
  do {
    const result = await fn();
    if (result) return result;
    await sleep(30);
  } while (Date.now() < end);
  assert.fail('Timed out waiting for ' + label);
};
const finish = async (name, expected) => {
  const result = await eventually(async () => {
    const state = await fleetProcessStatus(dir(name));
    if (state && !['starting', 'running'].includes(state.status)) return state;
  }, name);
  assert.equal(result.status, expected, JSON.stringify(result));
  assert.ok(result.finishedAt >= result.startedAt);
  return result;
};
const exists = (name) => fs.stat(path.join(cwd, name)).then(() => true, () => false);

try {
  await fs.mkdir(cwd);
  assert.equal(await fleetProcessStatus(dir('new')), null);
  assert.equal(await cancelFleetProcess(dir('new')), null);
  assert.deepEqual(await readFleetLog(dir('new')), { text: '', next: 0 });

  // Race an atomic receipt update with an open file descriptor. The old
  // inode now has zero links. A valid terminal receipt must still win.
  if (process.platform !== 'win32') {
    const changing = path.join(dir('changing'), 'process');
    const file = path.join(changing, 'state.json');
    const next = path.join(changing, 'state.next');
    const startedAt = Date.now();
    await fs.mkdir(changing, { recursive: true });
    await fs.writeFile(file, JSON.stringify({ status: 'starting', startedAt }));
    await fs.writeFile(next, JSON.stringify({ status: 'succeeded', startedAt, finishedAt: startedAt + 10, exitCode: 0 }));
    const open = fs.open;
    let replaced = false;
    fs.open = async (...args) => {
      const handle = await open(...args);
      if (args[0] === file && !replaced) {
        replaced = true;
        await fs.rename(next, file);
      }
      return handle;
    };
    try {
      assert.equal((await fleetProcessStatus(dir('changing'))).status, 'succeeded');
      assert.equal(replaced, true);
    } finally { fs.open = open; }
    await fs.link(file, next);
    assert.equal((await fleetProcessStatus(dir('changing'))).status, 'lost', 'An additional hard link is still invalid');
  }
  for (const file of [
    '../escape', 'conout$', 'x\uD800', '.aws/credentials', '/etc/passwd', 'sub/../../file', 'sub/./x', '.git/config', '.env.local', 'sub/.durango/keys',
    'C:/escape', 'a\\b', 'x:n', 'aux.log', 'a//b', 'foo\0x', 'x '.repeat(10), '', 0,
  ]) {
    await assert.rejects(run('invalid', spec('', { outputs: [file] })), /Invalid Fleet output/);
  }
  await assert.rejects(run('invalid', spec('', { command: 'also' })), /command/);
  await assert.rejects(run('invalid', spec('', { timeoutMs: -1 })), /timeout/);
  await assert.rejects(run('invalid', spec('', { argv: [] })), /argument list/);
  await assert.rejects(run('invalid', spec('', { env: { x: 1 } })), /environment/);
  await assert.rejects(startFleetProcess(path.join(cwd, 'job'), spec('')), /outside/);
  assert.equal(await fleetProcessStatus(dir('invalid')), null);
  assert.equal(await exists('job'), false);

  // The launcher is a separate short-lived process. It exits before the
  // command can finish and a new process takes over observation.
  const moduleURL = new URL('../src/main/fleet/supervisor.js', import.meta.url).href;
  const restart = spec(`
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(process.env.DURANGO_FLEET_WORKER, '1');
    assert.equal(process.env.ONLY_PREP, undefined);
    assert.equal(process.env.FLEET_TEST_ENV, 'local');
    assert.equal(process.env.GIT_DIR, undefined);
    assert.equal(process.env.DURANGO_CHECK_SLOT, undefined);
    assert.equal(process.env.DURANGO_FLEET_CHECK, undefined);
    assert.equal(process.env.PWD, process.cwd());
    assert.equal(fs.readFileSync('prepared', 'utf8'), 'ok');
    fs.mkdirSync('dist/nested', {recursive:true});
    fs.writeFileSync('dist/nested/result.bin', Buffer.from([0, 255, 1, 16]));
    fs.writeFileSync('dist/empty', '');
    process.stdout.write('🛰️ héllo 🌎');
    const wait = setInterval(() => {
      if (fs.existsSync('finish')) { clearInterval(wait); process.stderr.write(' done'); }
    }, 20);
  `, {
    env: { FLEET_TEST_ENV: 'local', DURANGO_FLEET_WORKER: '0' },
    prepare: {
      argv: node(`
        if (process.env.ELECTRON_RUN_AS_NODE !== '1' || process.env.ONLY_PREP !== 'enabled') process.exit(18);
        require('node:fs').writeFileSync('prepared', 'ok');
      `),
      env: { ONLY_PREP: 'enabled', ELECTRON_RUN_AS_NODE: '1' },
    },
    outputs: ['dist', 'dist/empty'],
  });
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import {startFleetProcess} from ${JSON.stringify(moduleURL)};
    await startFleetProcess(${JSON.stringify(dir('restart'))}, ${JSON.stringify(restart)});
  `], {
    timeout: 7000, env: { ...process.env, GIT_DIR: 'stale', DURANGO_CHECK_SLOT: 'stale', DURANGO_FLEET_CHECK: 'stale' },
  });
  await eventually(async () => (await readFleetLog(dir('restart'))).text.includes('héllo'), 'live output');
  assert.equal((await fleetProcessStatus(dir('restart'))).status, 'running');
  await assert.rejects(readFleetOutput(dir('restart'), 'dist/empty'), /unavailable/);
  await fs.writeFile(path.join(cwd, 'finish'), '');
  const success = await finish('restart', 'succeeded');
  assert.equal(success.exitCode, 0);
  assert.deepEqual(success.outputs.sort((a, b) => a.path.localeCompare(b.path)), [
    { path: 'dist/empty', size: 0 }, { path: 'dist/nested/result.bin', size: 4 },
  ]);
  await fs.rm(path.join(cwd, 'dist'), { recursive: true });
  assert.deepEqual(await readFleetOutput(dir('restart'), 'dist/empty'), { data: '', next: 0, done: true });
  const first = await readFleetOutput(dir('restart'), 'dist/nested/result.bin', 0, 2);
  assert.deepEqual(first, { data: 'AP8=', next: 2, done: false });
  assert.deepEqual(await readFleetOutput(dir('restart'), 'dist/nested/result.bin', first.next),
    { data: 'ARA=', next: 4, done: true });
  await assert.rejects(readFleetOutput(dir('restart'), '../state.json'), /unavailable/);
  await assert.rejects(readFleetOutput(dir('restart'), 'prepared'), /unavailable/);
  await assert.rejects(readFleetOutput(dir('restart'), 'dist/empty', 2), /Offset/);
  await assert.rejects(readFleetLog(dir('restart'), -1), /range/);
  for (const limit of [1, 2, 3, 5, 9, 131072]) {
    let content = '';
    let offset = 0;
    for (;;) {
      const { text, next } = await readFleetLog(dir('restart'), offset, limit);
      if (offset === next) break;
      content += text;
      offset = next;
    }
    assert.equal(content, '🛰️ héllo 🌎 done');
  }

  // Simultaneous requests and retries after completion execute the command once.
  const once = spec("require('node:fs').appendFileSync('launches', '1')");
  await Promise.all(Array.from({ length: 8 }, () => run('once', once)));
  const single = await finish('once', 'succeeded');
  assert.deepEqual(await run('once', once), single);
  assert.deepEqual(await cancelFleetProcess(dir('once')), single);
  assert.equal(await fs.readFile(path.join(cwd, 'launches'), 'utf8'), '1');
  await run('shell', { cwd, command: 'echo shell-output', timeoutMs: 5000 });
  await finish('shell', 'succeeded');
  assert.match((await readFleetLog(dir('shell'))).text, /shell-output/);

  await run('prepare-failed', spec("require('node:fs').writeFileSync('skipped', '')", {
    prepare: { argv: node('process.exit(12)') },
  }));
  const unprepared = await finish('prepare-failed', 'failed');
  assert.equal(unprepared.exitCode, 12);
  assert.match(unprepared.error, /preparation/);
  assert.equal(await exists('skipped'), false);
  await run('spawn-error', spec('', { argv: [path.join(fixture, 'does-not-exist')] }));
  assert.match((await finish('spawn-error', 'failed')).error, /ENOENT/);
  await run('nonzero', spec('process.exit(7)'));
  assert.equal((await finish('nonzero', 'failed')).exitCode, 7);
  await run('timeout', spec('setInterval(() => {}, 500)', { timeoutMs: 400 }));
  await finish('timeout', 'timed_out');

  const childScript = `
    const fs = require('node:fs');
    process.on('SIGTERM', () => {});
    setInterval(() => fs.appendFileSync('ticks', 'x'), 30);
    setTimeout(() => process.exit(), 5000);
  `;
  await run('cancel', spec(`
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}]);
    setInterval(() => {}, 500);
  `));
  await eventually(() => exists('ticks'), 'grandchild');
  await Promise.all([cancelFleetProcess(dir('cancel')), cancelFleetProcess(dir('cancel'))]);
  const cancelled = await finish('cancel', 'cancelled');
  assert.deepEqual(await run('cancel', once), cancelled);
  const ticks = await fs.readFile(path.join(cwd, 'ticks'), 'utf8');
  await sleep(250);
  assert.equal(await fs.readFile(path.join(cwd, 'ticks'), 'utf8'), ticks);

  await run('missing', spec('', { outputs: ['prepared', 'missing-output'] }));
  await finish('missing', 'failed');
  await assert.rejects(fs.stat(path.join(dir('missing'), 'process', 'output-0')), { code: 'ENOENT' });
  const privateFile = path.join(fixture, 'outside');
  await fs.writeFile(privateFile, 'private');
  await fs.mkdir(path.join(cwd, 'public'));
  await fs.symlink(fixture, path.join(cwd, 'public', 'link'), 'junction');
  await run('symlink', spec('', { outputs: ['public'] }));
  assert.match((await finish('symlink', 'failed')).error, /symbolic link/);
  await run('parent-link', spec('', { outputs: ['public/link/outside'] }));
  assert.match((await finish('parent-link', 'failed')).error, /symbolic link/);
  await fs.link(privateFile, path.join(cwd, 'hardlink'));
  await run('hardlink', spec('', { outputs: ['hardlink'] }));
  assert.match((await finish('hardlink', 'failed')).error, /regular output/);
  await assert.rejects(readFleetOutput(dir('hardlink'), 'hardlink'), /unavailable/);

  if (process.platform !== 'win32') {
    await fs.writeFile(path.join(cwd, 'large'), '');
    await fs.truncate(path.join(cwd, 'large'), 2 * 1024 ** 3 + 1);
    await run('large', spec('', { outputs: ['large'] }));
    assert.match((await finish('large', 'failed')).error, /size limit/);
  }
  await run('logs', spec('process.stdout.write(Buffer.alloc(17 * 1024 * 1024, 65))'));
  await finish('logs', 'succeeded');
  const truncated = await readFleetLog(dir('logs'), 16 * 1024 * 1024);
  assert.match(truncated.text, /truncated/);
  assert.ok(truncated.next < 16 * 1024 * 1024 + 100);

  // A torn receipt must not cause a fresh start or reveal unrelated files.
  const damaged = path.join(dir('damaged'), 'process');
  await fs.mkdir(damaged, { recursive: true });
  await fs.writeFile(path.join(damaged, 'state.json'), '{');
  assert.equal((await run('damaged', once)).status, 'lost');
  assert.equal(await fs.readFile(path.join(cwd, 'launches'), 'utf8'), '1');
  // Even a reused, live PID must never turn into a cancellation target.
  await fs.mkdir(path.join(dir('stale'), 'process'), { recursive: true });
  await fs.writeFile(path.join(dir('stale'), 'process', 'state.json'), JSON.stringify({
    status: 'running', startedAt: 1, deadline: 1000, pid: process.pid,
  }));
  assert.equal((await cancelFleetProcess(dir('stale'))).status, 'lost');
  assert.equal((await run('stale', once)).status, 'lost');
  console.log('Fleet supervisor, restart recovery, cancellation, bounds and artifact checks passed.');
} finally {
  const jobs = (await fs.readdir(fixture)).filter((name) => name !== 'checkout' && name !== 'outside');
  await Promise.allSettled(jobs.map((name) => cancelFleetProcess(dir(name))));
  await fs.rm(fixture, { recursive: true, force: true });
}
