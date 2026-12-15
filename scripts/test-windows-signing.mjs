import assert from 'node:assert/strict';
import path from 'node:path';
import { mock } from 'node:test';
import childProcess from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const calls = [];
const stub = mock.method(childProcess, 'execFileSync', (program, args) => {
  assert.equal(program, 'pwsh.exe');
  assert.equal(path.basename(args[args.indexOf('-File') + 1]), 'windows-signing.ps1');
  calls.push(args.slice(args.indexOf('-FilePath') + 1));
});
const { windowsPublisher, checkWindowsExecutable } = require('./windows-signing.cjs');
assert.throws(() => windowsPublisher({}), /WINDOWS_PUBLISHER/);
assert.throws(() => windowsPublisher({ WINDOWS_PUBLISHER: 'Example' }), /WINDOWS_PUBLISHER/);
process.env.WINDOWS_PUBLISHER = 'CN="Example, Inc.", O="Example, Inc.", C=US';
const loadForge = async () => {
  delete require.cache[require.resolve('../forge.config.js')];
  const { hooks, makers } = require('../forge.config.js');
  const nsis = makers.find(({ platforms }) => platforms?.includes('win32'));
  const { win } = await nsis.config.getAppBuilderConfig();
  return { hooks, win };
};
delete process.env.DURANGO_SIGN_WINDOWS;
assert.equal((await loadForge()).win.sign, undefined, 'ordinary local builds stay offline');
process.env.DURANGO_SIGN_WINDOWS = '1';
const { hooks, win } = await loadForge();
const dir = path.resolve('build & sign');
await hooks.postPackage({}, { platform: 'win32', outputPaths: [dir] });
assert.deepEqual(win.signingHashAlgorithms, ['sha256']);
await win.sign({ path: path.join(dir, 'uninstaller.exe') });
const setup = path.join(dir, 'setup.exe');
await win.sign({ path: setup });
checkWindowsExecutable(setup);
assert.deepEqual(calls, [
  [path.join(dir, 'Durango Code.exe'), '-Sign'],
  [path.join(dir, 'uninstaller.exe'), '-Sign'],
  [setup, '-Sign'],
  [setup],
]);
stub.mock.mockImplementation(() => { throw new Error('invalid signature'); });
assert.throws(() => win.sign({ path: setup }), /invalid signature/);
assert.throws(() => checkWindowsExecutable(setup), /invalid signature/);
console.log('Windows signing hooks passed');
