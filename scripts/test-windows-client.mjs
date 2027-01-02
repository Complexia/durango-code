import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildGitStatusMaps } from '../src/main/git-utils.js';
import { resolvedCliSpec, runProviderCommand } from '../src/main/provider-cli.js';
import { checkProviderUpdate, readCodexLatestVersion, updateProviderTool } from '../src/main/provider-updates.js';
import { findExecutableInPath } from '../src/main/shell-env.js';

const dirs = Array.from({ length: 30 }, (_, i) => `C:\\Tools${i}`);
const probes = [];
const result = await findExecutableInPath('missing', {
  Path: [...dirs, 'c:/tools0/', '"C:\\TOOLS1"', '.', 'relative'].join(';'),
  PathExt: '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC;.exe',
}, 'win32', async (candidate) => {
  probes.push(candidate);
  return false;
});
assert.equal(result, null);
assert.equal(probes.length, 30 * 11);
assert.equal(new Set(probes.map(p => p.toLowerCase())).size, probes.length);
assert.deepEqual(probes.slice(0, 4), ['com', 'exe', 'bat', 'cmd'].map(ext => `C:\\Tools0\\missing.${ext}`));

const env = { ComSpec: 'C:\\Windows\\System32\\cmd.exe', NO_COLOR: '1' };
const win = { platform: 'win32', env };
const native = 'C:\\Program Files\\Claude\\claude.EXE';
const auth = resolvedCliSpec(native, ['auth', 'status'], win);
assert.equal(auth.command, native);
assert.deepEqual(auth.args, ['auth', 'status']);
assert.equal(auth.options.windowsHide, true);
assert.equal(auth.options.windowsVerbatimArguments, undefined);

const shim = 'C:\\Users\\A & B (test)\\npm\\codex.cmd';
const login = resolvedCliSpec(shim, ['login', 'status'], win);
assert.equal(login.command, env.ComSpec);
assert.equal(login.options.env.DURANGO_CLI_SHIM, shim);
assert.equal(login.options.env.NO_COLOR, '1');
assert.equal(login.options.windowsVerbatimArguments, true);
assert.equal(login.options.windowsHide, true);
assert.deepEqual(login.args, ['/d', '/v:off', '/s', '/c', '""%DURANGO_CLI_SHIM%" login status"']);
assert.equal(env.DURANGO_CLI_SHIM, undefined);
for (const arg of ['two words', 'a&b', '%TEMP%', 'x"y', 'a\nb']) {
  assert.throws(() => resolvedCliSpec(shim, ['view', arg], win), /Unsupported/);
}

assert.equal(resolvedCliSpec(shim, ['--tools', ''], win).args.at(-1), '""%DURANGO_CLI_SHIM%" --tools """');

const npmCalls = [];
assert.equal(await readCodexLatestVersion({
  platform: 'win32',
  arch: 'x64',
  run: async ([name, ...args]) => {
    assert.equal(name, 'npm');
    npmCalls.push(resolvedCliSpec('C:\\Program Files\\nodejs\\npm.cmd', args, win).args.at(-1));
    return { stdout: args.includes('--json') ? JSON.stringify({
      version: '1.2.3',
      optionalDependencies: { '@openai/codex-win32-x64': 'npm:@openai/codex@1.2.3-win32-x64' },
    }) : '1.2.3-win32-x64' };
  },
}), '1.2.3');
assert.deepEqual(npmCalls, [
  '""%DURANGO_CLI_SHIM%" view @openai/codex@latest version optionalDependencies --json"',
  '""%DURANGO_CLI_SHIM%" view @openai/codex@1.2.3-win32-x64 version"',
]);

for (const root of ['C:/work/repo', 'C:/', '//server/share/project']) {
  const file = path.win32.resolve(root, 'src/nested/app.ts');
  const maps = buildGitStatusMaps([{ fullPath: file, kind: 'modified' }], root, path.win32);
  assert.equal(maps.directStatuses.get(file).label, 'M');
  assert.deepEqual([...maps.aggregateStatuses.keys()], [
    path.win32.resolve(root, 'src/nested'),
    path.win32.resolve(root, 'src'),
  ]);
}

// Standalone Windows smoke test. Use only a temporary local CLI, without
// calling real provider accounts, package managers or update services.
if (process.platform === 'win32') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'Provider & CLI (test) '));
  try {
    const command = path.join(dir, 'fixture.cmd');
    await fs.writeFile(command, [
      '@echo off',
      'if "%1"=="--version" echo 1.2.3',
      'if "%1"=="login" echo Logged in using ChatGPT',
      'if "%1"=="update" echo updated',
      'exit /b 0',
    ].join('\r\n'));
    const config = {
      id: 'codex', label: 'Fixture', command,
      statusCommand: ['login', 'status'], updateCommands: [['update']],
    };
    const state = await checkProviderUpdate(config);
    assert.equal(state.currentVersion, '1.2.3');
    assert.equal(state.auth.authenticated, true);
    assert.equal((await updateProviderTool(config)).output, 'updated');
    assert.equal((await runProviderCommand([process.execPath, '--version'], 5000)).stdout.trim(), process.version);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
console.log('Windows client checks passed' + (process.platform === 'win32' ? ' including native smoke test' : ' (native smoke test skipped)'));
