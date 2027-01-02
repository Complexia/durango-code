import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { CLI_COMMANDS, CLI_FLAGS, cliArgsFromArgv } from '../src/main/cli-argv.js';
import {
  installLinuxCliLauncher, LINUX_CLI_BOOTSTRAP_RELATIVE, LINUX_LAUNCHER_NAME,
  renderLinuxCliBootstrap, renderLinuxLauncherScript,
} from './linux-cli-launcher.mjs';

const exe = '/usr/lib/durango-code/durango-code';
const cliCases = [
  ['remote', 'machines'], ['connect', '.'],
  ['fleet', 'status', '--json'], ['job', 'run', '--', 'echo', 'two words'],
  ...Array.from(CLI_COMMANDS, (cmd) => [cmd]),
  ...['sl', 'smartlog', 'log', 'show', 'history', 'blame', 'revert', 'commit'].map((cmd) => ['--json', cmd]),
  ...['--version', '-v', '--help', '-h'].map((flag) => [flag]),
  ['ws', 'new', 'rich-messages'], ['change', 'create', '--title', 'x'],
  ['land', '--all'], ['git-credential', 'get'], ['--json', 'ws', 'list'],
  ['--path', '/repo', 'status'], ['--path=/repo', 'status'], ['--json', '--version'],
  ['--help', '--path', '/repo'], ['--path', '', '-v'], ['--', 'status'],
  ['ws', 'run', '--', '', 'two words', "quote's", '$HOME', '*', 'two\nlines'],
];
const guiCases = [
  [], ['.'], ['orion://auth/callback?code=abc'], ['--no-sandbox'],
  ['--password-store=gnome-libsecret'], ['/home/me/project'],
  ['--password-store=gnome-libsecret', 'orion://auth/callback?code=abc'],
  ['--no-sandbox', '/home/me/project'], ['orion://auth/callback', 'ws'], ['wsx'],
  ['--version', 'project'], ['--help', ''], ['--path=/repo', 'project', 'status'],
  ['--path', '/repo', 'project', '--version'], [''],
];
for (const args of cliCases) assert.deepEqual(cliArgsFromArgv([exe, ...args]), args);
for (const args of guiCases) assert.equal(cliArgsFromArgv([exe, ...args]), null);
assert.deepEqual(cliArgsFromArgv(['electron', '.', 'ws', 'list'], { defaultApp: true }), ['ws', 'list']);
assert.equal(cliArgsFromArgv(['electron', '.'], { defaultApp: true }), null);

// --- End to end, in Electron -------------------------------------------------------

const codeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliDir = process.env.ORION_BUNDLED_CLI_DIR || path.join(codeRoot, 'node_modules', 'durango-code');
if (!existsSync(path.join(cliDir, 'dist', 'index.js'))) {
  const message = `no bundled CLI at ${cliDir} (install dependencies, or set ORION_BUNDLED_CLI_DIR)`;
  if (process.env.CI) throw new Error(`test-cli-from-argv: ${message}`);
  console.log(`test-cli-from-argv: skipped the Electron run: ${message}`);
  process.exit(0);
}
const cliVersion = JSON.parse(readFileSync(path.join(cliDir, 'package.json'), 'utf8')).version;

const testRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orion-cli-argv-test-')));
const userData = path.join(testRoot, 'userData');
const fixture = path.join(codeRoot, 'scripts', `.orion-cli-argv-${process.pid}.mjs`);
const fleetHost = path.join(testRoot, 'fleet-host');
await fs.writeFile(
  path.join(testRoot, 'entry.mjs'),
  `import { app } from 'electron';
app.setPath('userData', ${JSON.stringify(userData)});
await import(${JSON.stringify(path.join(codeRoot, 'src', 'main', 'run-cli-from-argv.js'))});
// Reached only when the launch was not a CLI call.
console.log('APP-STARTED');
app.exit(0);
`
);
try {
  await build({ entryPoints: [path.join(testRoot, 'entry.mjs')], outfile: fixture, bundle: true, platform: 'node', format: 'esm', packages: 'external' });
  const electron = createRequire(import.meta.url)('electron');
  await fs.mkdir(path.join(testRoot, 'home'));
  // A headless host starts its dependency and check subprocesses with
  // Electron in Node mode and the script path from its own argv.
  await fs.mkdir(path.join(fleetHost, 'dist'), { recursive: true });
  await fs.writeFile(path.join(fleetHost, 'package.json'), '{"type":"module"}');
  await fs.writeFile(path.join(fleetHost, 'dist', 'index.js'), `
    import { execFileSync } from 'node:child_process';
    if (process.argv[2] === 'job') console.log(process.argv.slice(2).join(' '));
    else process.stdout.write(execFileSync(process.execPath, [process.argv[1], 'job', 'worker'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 15000,
    }));
  `);
  if (process.platform === 'linux') await testLinuxLauncher(electron);
  const run = (args, bundle = cliDir) => {
    const result = spawnSync(electron, [fixture, ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        HOME: path.join(testRoot, 'home'),
        ORION_BUNDLED_CLI_DIR: bundle,
        DURANGO_CODE_TOKEN: '',
        ELECTRON_RUN_AS_NODE: '',
        ORION_DEV_USER_DATA: '',
        NO_COLOR: '1',
      },
    });
    if (result.error) throw result.error;
    return result;
  };

  const version = run(['--version']);
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), cliVersion);
  assert.doesNotMatch(version.stdout, /APP-STARTED/);
  // Every launcher was written before ready, into the dev profile (this is an
  // unpackaged run), never the installed app's.
  const devBin = path.join(`${userData} (dev)`, 'bin');
  for (const name of ['durango-code.mjs', 'durango-code', 'ds', 'durango-source', 'orion-cli']) {
    assert.ok(existsSync(path.join(devBin, name)), `${name} in the dev profile`);
  }
  assert.equal(existsSync(path.join(userData, 'bin')), false);

  for (const command of ['fleet', 'job']) {
    const status = run([command, 'status', '--json']);
    assert.equal(status.status, 0, status.stderr);
    assert.doesNotMatch(status.stdout, /APP-STARTED/);
    const result = JSON.parse(status.stdout);
    assert.equal(result.enabled, false);
    assert.deepEqual(result.jobs, []);
  }

  const worker = run(['connect', '.', '--exec', '--fleet'], fleetHost);
  assert.equal(worker.status, 0, worker.stderr);
  assert.equal(worker.stdout.trim(), 'job worker');

  // Options before the command.
  const leading = run(['--json', 'ws', 'list']);
  assert.equal(leading.status, 0, leading.stderr);
  assert.match(leading.stdout.trim().split('\n').at(-1), /^\{/);
  assert.doesNotMatch(leading.stdout, /APP-STARTED/);

  // The CLI's exit code comes through.
  const missing = run(['ws', 'path', 'no-such-workspace']);
  assert.equal(missing.signal, null);
  assert.equal(typeof missing.status, 'number');
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /no-such-workspace/);
  assert.doesNotMatch(missing.stdout, /APP-STARTED/);

  // Killing the app process (it waits in spawnSync, so it cannot forward the
  // signal) does not leave the CLI running: a stub CLI that only waits.
  const stubCli = path.join(testRoot, 'stub-cli');
  await fs.mkdir(path.join(stubCli, 'dist'), { recursive: true });
  await fs.writeFile(path.join(stubCli, 'package.json'), JSON.stringify({ name: 'durango-code', version: '0.0.0-stub', type: 'module' }));
  await fs.writeFile(path.join(stubCli, 'dist', 'index.js'), "console.log(`CLI-PID ${process.pid}`);\nsetInterval(() => {}, 1000);\n");
  const parent = spawn(electron, [fixture, 'ws', 'serve', 'x'], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, HOME: path.join(testRoot, 'home'), ORION_BUNDLED_CLI_DIR: stubCli, ELECTRON_RUN_AS_NODE: '', ORION_DEV_USER_DATA: '' },
  });
  const cliPid = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`stub CLI never started: ${out}`)), 30_000);
    parent.stdout.on('data', (chunk) => {
      out += chunk;
      const match = /CLI-PID (\d+)/.exec(out);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
  });
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  assert.ok(alive(cliPid));
  parent.kill('SIGTERM');
  const deadline = Date.now() + 10_000;
  while (alive(cliPid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
  const survived = alive(cliPid);
  if (survived) process.kill(cliPid, 'SIGKILL');
  assert.equal(survived, false, 'the CLI stops once the app process is killed');

  // A sign-in callback URL still starts the app.
  const url = run(['orion://auth/callback?code=abc']);
  assert.match(url.stdout, /APP-STARTED/);
} finally {
  await fs.rm(fixture, { force: true });
  await fs.rm(testRoot, { recursive: true, force: true });
}

console.log('test-cli-from-argv: ok');

async function testLinuxLauncher(electron) {
  const prefix = path.join(testRoot, "package with space's");
  const appDir = path.join(prefix, 'lib', 'durango-code');
  const binDir = path.join(prefix, 'bin');
  const launcher = path.join(binDir, 'durango-code');
  const binary = path.join(appDir, 'durango-code');
  const script = path.join(appDir, LINUX_LAUNCHER_NAME);
  const bootstrap = path.join(appDir, LINUX_CLI_BOOTSTRAP_RELATIVE);
  const bundledPackage = path.join(appDir, 'resources', 'app.asar.unpacked', 'node_modules', 'durango-code');
  const env = {
    ...process.env,
    HOME: path.join(testRoot, 'home'),
    PATH: `${binDir}:${process.env.PATH}`,
    ORION_BUNDLED_CLI_DIR: '',
    DURANGO_CODE_TOKEN: '',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const run = (command, args, extraEnv = {}) => execFileSync(command, args, {
    cwd: prefix, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 30_000,
  });

  installLinuxCliLauncher(appDir);
  assert.equal((await fs.stat(script)).mode & 0o777, 0o755);
  assert.equal((await fs.stat(bootstrap)).mode & 0o777, 0o644);
  assert.equal(await fs.readFile(script, 'utf8'), renderLinuxLauncherScript({
    commands: CLI_COMMANDS, flags: CLI_FLAGS, executableName: 'durango-code', bootstrapRelative: LINUX_CLI_BOOTSTRAP_RELATIVE,
  }));
  assert.equal(await fs.readFile(bootstrap, 'utf8'), renderLinuxCliBootstrap());
  await fs.mkdir(binDir);
  await fs.symlink(path.relative(binDir, script), launcher);
  await fs.writeFile(binary, `#!/bin/sh
printf '%s\\0' "\${ELECTRON_RUN_AS_NODE-unset}"
for arg do printf '%s\\0' "$arg"; done
`, { mode: 0o755 });

  const recorded = (args, extraEnv) => run(launcher, args, extraEnv).split('\0').slice(0, -1);
  assert.deepEqual(recorded(['--version']), ['unset', '--version'], 'missing CLI uses Electron fallback');
  assert.deepEqual(
    recorded(['--version'], { ORION_BUNDLED_CLI_DIR: path.join(testRoot, 'unbuilt-cli') }),
    ['unset', '--version'],
    'stale ORION_BUNDLED_CLI_DIR without dist/index.js falls back to Electron',
  );
  await fs.mkdir(path.dirname(bundledPackage), { recursive: true });
  await fs.symlink(cliDir, bundledPackage);
  for (const args of [...cliCases, ...guiCases]) {
    const cliArgs = cliArgsFromArgv([exe, ...args]);
    assert.deepEqual(recorded(args), cliArgs ? ['1', bootstrap, ...cliArgs] : ['unset', ...args], JSON.stringify(args));
  }
  for (const args of guiCases) {
    assert.deepEqual(recorded(args, { ELECTRON_RUN_AS_NODE: '1' }), ['unset', ...args], JSON.stringify(args));
  }
  await fs.unlink(bootstrap);
  assert.deepEqual(recorded(['--version'], { ORION_BUNDLED_CLI_DIR: cliDir }), ['unset', '--version'], 'missing bootstrap');
  installLinuxCliLauncher(appDir);

  await fs.unlink(binary);
  await fs.symlink(electron, binary);
  assert.equal(run('durango-code', ['--version']).trim(), cliVersion);
  for (const command of ['fleet', 'job']) {
    const status = JSON.parse(run('durango-code', [command, 'status', '--json']));
    assert.equal(status.enabled, false);
    assert.deepEqual(status.jobs, []);
  }
  const worker = run('durango-code', ['remote', 'host', '--exec', '--fleet'], { ORION_BUNDLED_CLI_DIR: fleetHost });
  assert.equal(worker.trim(), 'job worker');
  const list = JSON.parse(run('./bin/durango-code', ['--json', 'ws', 'list']));
  assert.ok(Array.isArray(list.workspaces));

  // A CLI probe reports the public argv[1], the real PID, and what child
  // processes see. Use an override to also exercise packages outside the asar.
  const probe = path.join(testRoot, 'probe');
  await fs.mkdir(path.join(probe, 'dist'), { recursive: true });
  await fs.writeFile(path.join(probe, 'package.json'), '{"type":"module"}');
  await fs.writeFile(path.join(probe, 'dist', 'index.js'), `
import { spawn } from 'node:child_process';
import { once } from 'node:events';
async function output(command, args, options) {
  const child = spawn(command, args, options);
  const done = once(child, 'close');
  let text = '';
  for await (const chunk of child.stdout) text += chunk;
  const [status] = await done;
  if (status !== 0) throw new Error(command + ' exited ' + status);
  return text.trim();
}
console.log(JSON.stringify({
  pid: process.pid, argv: process.argv.slice(1),
  nodeMode: process.env.ELECTRON_RUN_AS_NODE,
  invokedPath: process.env.DURANGO_CODE_INVOKED_PATH, invokedAs: process.env.DURANGO_CODE_INVOKED_AS,
  noUpdate: process.env.DURANGO_CODE_NO_UPDATE_CHECK,
  shell: await output('/bin/sh', ['-c', 'echo "\${ELECTRON_RUN_AS_NODE-unset}"']),
  electron: await output(process.execPath, ['-p', 'process.env.ELECTRON_RUN_AS_NODE + process.env.PROBE'], { env: { PROBE: '-child' } }),
}));
setInterval(() => {}, 1000);
`);
  const args = ['ws', 'serve', 'some workspace'];
  const child = spawn('./bin/durango-code', args, {
    cwd: prefix, env: { ...env, ORION_BUNDLED_CLI_DIR: probe }, stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 30_000, killSignal: 'SIGKILL',
  });
  const exited = once(child, 'exit');
  try {
    let output = '';
    for await (const chunk of child.stdout) {
      output += chunk;
      if (output.includes('\n')) break;
    }
    assert.deepEqual(JSON.parse(output), {
      pid: child.pid, argv: [launcher, ...args], noUpdate: '1', shell: 'unset', electron: '1-child',
    });
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [null, 'SIGTERM']);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
}
