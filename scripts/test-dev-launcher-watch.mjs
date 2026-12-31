// Tests that a development build quits with the Forge run that launched it
// (src/main/dev-launcher-watch.js), and Vite's watch processes with Forge
// (scripts/exit-with-forge.mjs).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { quitWithDevLauncher } from '../src/main/dev-launcher-watch.js';

const fakeApp = (isPackaged = false) => {
  const calls = [];
  return { isPackaged, calls, quit: () => calls.push('quit'), exit: () => calls.push('exit') };
};
const startLauncher = async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  return child;
};

// Keeps running while every launcher lives, quits once when either one is
// killed, then forces the exit if the quit is held open.
{
  const [cli, forge] = await Promise.all([startLauncher(), startLauncher()]);
  try {
    const app = fakeApp();
    quitWithDevLauncher({ app, pids: `${forge.pid},${cli.pid}`, checkIntervalMs: 10, forceExitMs: 500 });
    await delay(100);
    assert.deepEqual(app.calls, []);
    cli.kill('SIGKILL');
    await once(cli, 'exit');
    await delay(100);
    assert.deepEqual(app.calls, ['quit']);
    await delay(700);
    assert.deepEqual(app.calls, ['quit', 'exit']);
  } finally {
    cli.kill('SIGKILL');
    forge.kill('SIGKILL');
  }
}

// Packaged apps and builds started without Forge are never watched.
for (const [app, pids] of [[fakeApp(true), '4242'], [fakeApp(), ''], [fakeApp(), 'x,0,1']]) {
  quitWithDevLauncher({ app, pids, alive: () => false, checkIntervalMs: 10, forceExitMs: 10 });
  await delay(60);
  assert.deepEqual(app.calls, []);
}

// A Vite watch process ends when its channel to Forge closes. Any other process
// that loads the configs keeps running.
for (const [watch, ends] of [['1', true], ['', false]]) {
  const helper = new URL('./exit-with-forge.mjs', import.meta.url).href;
  const script = `import { exitWithForge } from ${JSON.stringify(helper)}; exitWithForge(); setInterval(() => {}, 1000); process.send('ready');`;
  const worker = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, FORGE_VITE_WATCH: watch },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  try {
    await once(worker, 'message');
    const exited = once(worker, 'exit').then(() => true);
    worker.disconnect();
    assert.equal(await Promise.race([exited, delay(ends ? 5000 : 300, false)]), ends);
  } finally {
    worker.kill('SIGKILL');
  }
}

console.log('dev launcher watch tests passed');
