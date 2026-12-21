import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The bundled durango-code CLI and Durango workspaces end to end: the PATH
// launchers, and `ws new` / `ws list` / `ws rm` driven through the main
// process helpers against a throwaway repository. HOME points at a temp dir
// so the CLI's workspace registry and credentials never touch the real ones.

const codeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orion-durango-ws-test-')));
process.env.HOME = path.join(testRoot, 'home');
await fs.mkdir(process.env.HOME);
process.env.ORION_BUNDLED_CLI_DIR = path.join(codeRoot, 'node_modules', 'durango-code');
for (const name of ['DURANGO_CODE_TOKEN', 'ORION_TOKEN', 'DURANGO_CODE_CONFIG_DIR', 'ORION_CONFIG_DIR', 'DURANGO_WS_ROOT']) {
  delete process.env[name];
}

const { app, ipcMain } = await import('electron');
app.setPath('userData', path.join(testRoot, 'userData'));
const cli = await import('../src/main/bundled-cli.js');
const workspaces = await import('../src/main/durango-workspaces.js');
const source = await import('../src/main/source-branches.js');
const activity = await import('../src/main/source-activity.js');

const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;
const run = (file, args, options = {}) =>
  execFileSync(file, args, { encoding: 'utf8', env: childEnv, ...options }).trim();
const git = (cwd, ...args) =>
  run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args]);

try {
  // --- Launchers ---------------------------------------------------------------
  // Source can be opened before the startup task installs the current
  // launcher. Exercise fresh and stale profiles through the real handlers.
  const { registerWorkspacesIpc } = await import('../src/main/ipc/workspaces-ipc.js');
  const wrapper = cli.bundledCliCommand().args[0];
  for (const action of ['sourceCheckout', 'sourceBranches']) {
    const handlers = new Map();
    const handle = ipcMain.handle;
    try {
      ipcMain.handle = (channel, handler) => handlers.set(channel, handler);
      registerWorkspacesIpc({
        getDurangoWebUrl: () => new URL('http://127.0.0.1'),
        readAccountSession: async () => null,
      });
    } finally {
      ipcMain.handle = handle;
    }
    if (action === 'sourceBranches') await fs.writeFile(wrapper, '// previous build');
    const response = await handlers.get(`durangoWorkspace:${action}`)(null, { projectPath: testRoot });
    assert.equal(response.ok, false, 'testRoot is not a linked checkout');
    assert.ok((await fs.readFile(wrapper, 'utf8')).includes(JSON.stringify(cli.bundledCliEntry())));
  }
  const binDir = await cli.installBundledCliShims();
  assert.equal(binDir, path.join(testRoot, 'userData', 'bin'));
  for (const alias of cli.CLI_ALIASES) assert.ok(existsSync(path.join(binDir, alias)), `${alias} launcher`);
  assert.equal(run(path.join(binDir, 'durango-code'), ['--version']), cli.bundledCliVersion());
  assert.equal(run(path.join(binDir, 'ds'), ['--version']), cli.bundledCliVersion());
  // Installing again over unchanged launchers is a no-op.
  assert.equal(await cli.installBundledCliShims(), binDir);

  // --- A Durango repository with a project in a subdirectory -------------------
  const repo = path.join(testRoot, 'repo');
  await fs.mkdir(path.join(repo, 'app'), { recursive: true });
  await fs.writeFile(path.join(repo, 'durango.toml'), '[workspace]\nport_block = 10\n');
  await fs.writeFile(path.join(repo, 'app', 'index.js'), 'console.log("hi");\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');

  const plain = path.join(testRoot, 'plain');
  await fs.mkdir(plain);
  git(plain, 'init', '-q');
  assert.equal((await workspaces.inspectDurangoWorkspaceProject(plain)).eligible, false, 'no durango.toml');
  assert.equal((await workspaces.inspectDurangoWorkspaceProject(testRoot)).eligible, false, 'not a repository');

  const inspection = await workspaces.inspectDurangoWorkspaceProject(path.join(repo, 'app'));
  assert.equal(inspection.eligible, true);
  assert.equal(inspection.baseRoot, repo);
  assert.equal(inspection.relativeDir, 'app');

  // --- ws new ------------------------------------------------------------------
  const created = await workspaces.createDurangoWorkspace({ projectPath: path.join(repo, 'app'), name: 'test-ws' });
  assert.equal(created.ok, true, created.error);
  const workspace = created.workspace;
  assert.equal(workspace.name, 'test-ws');
  assert.equal(workspace.repo, repo);
  assert.equal(workspace.workingDir, path.join(workspace.path, 'app'));
  assert.ok(existsSync(path.join(workspace.workingDir, 'index.js')));
  assert.equal(workspace.portBlock, 10);

  // A taken name gets a suffix instead of failing the thread's turn.
  const second = await workspaces.createDurangoWorkspace({ projectPath: repo, name: 'test-ws' });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.workspace.name, 'test-ws-2');
  assert.equal(second.workspace.workingDir, second.workspace.path);

  // A workspace opened as a project is not a base checkout.
  assert.equal((await workspaces.inspectDurangoWorkspaceProject(workspace.path)).reason, 'worktree');

  // Commands the CLI starts must not inherit Electron's run-as-Node switch.
  const childOutput = run(
    path.join(binDir, 'durango-code'),
    ['ws', 'run', 'test-ws', '--repo', repo, '--', 'sh', '-c', 'echo "${ELECTRON_RUN_AS_NODE:-unset} $DURANGO_WS"'],
    { cwd: repo }
  );
  assert.equal(childOutput, 'unset test-ws');

  // --- Status --------------------------------------------------------------------
  const status = await workspaces.durangoWorkspaceStatus({ path: workspace.path, name: workspace.name, repo });
  assert.equal(status.ok, true);
  assert.equal(status.exists, true);
  assert.equal(status.registered, true);
  assert.equal(status.server, null);
  assert.equal(status.change, null);
  assert.equal(status.landing, false);
  assert.deepEqual(workspaces.missingDurangoWorkspaces([workspace.path]), []);

  // Direct reads of server-slots.json and .durango/change.json reflect running,
  // queued, dead-PID pruned, and local change state without spawning the CLI.
  const slotsFile = path.join(process.env.HOME, '.durango', 'server-slots.json');
  const writeJsonAtomic = async (filePath, payload) => {
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(payload));
    await fs.rename(tmp, filePath);
  };
  await writeJsonAtomic(slotsFile, {
    version: 1,
    running: [{ workspace: workspace.name, path: workspace.path, ports: [3100, 3109], command: 'dev', pid: process.pid, childPid: null, startedAt: new Date().toISOString() }],
    queue: [],
  });
  assert.equal(
    (await workspaces.durangoWorkspaceStatus({ path: workspace.path, name: workspace.name, repo })).server,
    'running',
    'alive server-slot pid reports running'
  );
  await writeJsonAtomic(slotsFile, {
    version: 1,
    running: [{ workspace: workspace.name, path: workspace.path, ports: [3100, 3109], command: 'dev', pid: 99999999, childPid: null, startedAt: new Date().toISOString() }],
    queue: [{ workspace: workspace.name, pid: process.pid, since: new Date().toISOString() }],
  });
  assert.equal(
    (await workspaces.durangoWorkspaceStatus({ path: workspace.path, name: workspace.name, repo })).server,
    'queued',
    'dead running pid is pruned and alive queued pid reports queued'
  );
  await writeJsonAtomic(slotsFile, { version: 1, running: [], queue: [] });
  assert.equal(
    (await workspaces.durangoWorkspaceStatus({ path: workspace.path, name: workspace.name, repo })).server,
    null,
    'empty slots reports null'
  );

  // Process-group liveness (`childPid`): alive child process group reports
  // running even when the wrapper `pid` is dead; killing the group clears it.
  const detachedChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    detached: true,
    stdio: 'ignore',
  });
  try {
    await writeJsonAtomic(slotsFile, {
      version: 1,
      running: [{ workspace: workspace.name, path: workspace.path, ports: [3100, 3109], command: 'dev', pid: 99999999, childPid: detachedChild.pid, startedAt: new Date().toISOString() }],
      queue: [],
    });
    assert.equal(
      (await workspaces.durangoWorkspaceStatus({ path: workspace.path, name: workspace.name, repo })).server,
      'running',
      'alive childPid process group reports running even if wrapper pid exited'
    );
  } finally {
    try {
      process.kill(-detachedChild.pid, 'SIGKILL');
    } catch {
      detachedChild.kill('SIGKILL');
    }
    await new Promise((resolve) => detachedChild.once('close', resolve));
  }
  assert.equal(
    (await workspaces.durangoWorkspaceStatus({ path: workspace.path, name: workspace.name, repo })).server,
    null,
    'once childPid process group exits, server status clears without rewriting slots file'
  );

  // Corrupt JSON and deleted server-slots.json evict cleanly without crashing.
  await fs.writeFile(slotsFile, '{broken-json');
  assert.equal(
    (await workspaces.durangoWorkspaceStatus({ path: workspace.path, name: workspace.name, repo })).server,
    null,
    'corrupt server-slots.json degrades gracefully to null'
  );
  await fs.rm(slotsFile, { force: true });
  assert.equal(
    (await workspaces.durangoWorkspaceStatus({ path: workspace.path, name: workspace.name, repo })).server,
    null,
    'missing server-slots.json degrades gracefully to null'
  );
  await writeJsonAtomic(slotsFile, { version: 1, running: [], queue: [] });

  // Empty workspacePath must not spuriously resolve to process.cwd().
  assert.equal(
    (await workspaces.durangoWorkspaceStatus({ path: '' })).registered,
    false,
    'empty path does not match a workspace via process.cwd()'
  );

  // Direct registry lookup (`findDurangoWorkspace`) + symlink path matching + cache immutability.
  const found = await workspaces.findDurangoWorkspace({ projectPath: path.join(repo, 'app'), name: workspace.name });
  assert.equal(found.ok, true);
  assert.equal(found.workspace?.path, workspace.path);

  const symlinkPath = path.join(testRoot, 'ws-symlink');
  await fs.symlink(workspace.path, symlinkPath);
  assert.equal(
    (await workspaces.durangoWorkspaceStatus({ path: symlinkPath })).registered,
    true,
    'durangoWorkspaceStatus resolves symlinked workspace paths canonically'
  );
  await fs.rm(symlinkPath, { force: true });

  const regCopy = workspaces.readWorkspaceRegistry();
  const initialCount = regCopy.length;
  regCopy.pop();
  assert.equal(
    workspaces.readWorkspaceRegistry().length,
    initialCount,
    'mutating readWorkspaceRegistry() result does not corrupt internal cache'
  );

  await fs.mkdir(path.join(workspace.path, '.durango'), { recursive: true });
  await fs.writeFile(
    path.join(workspace.path, '.durango', 'change.json'),
    JSON.stringify({ changeId: 'chg_test12345678', status: 'open' })
  );
  const withChange = await workspaces.durangoWorkspaceStatus({ path: workspace.path, name: workspace.name, repo });
  assert.deepEqual(withChange.change, {
    changeId: 'chg_test12345678',
    status: 'open',
    url: null,
    title: null,
    rejection: null,
  });
  const located = await workspaces.locateDurangoChange('chg_test12345678');
  assert.equal(located?.workspace, workspace.path, 'locateDurangoChange finds holder directly from workspaces.json');
  assert.equal(located?.repo, repo);
  // Strict checksPassed: missing editsDigest or mismatched baseOid must NOT pass checks.
  await fs.writeFile(
    path.join(workspace.path, '.durango', 'change.json'),
    JSON.stringify({
      changeId: 'chg_test12345678',
      status: 'open',
      checked: { digest: 'dig123', baseOid: '000', commands: { 'durango-code-desktop': 'bun test' }, at: new Date().toISOString() },
    })
  );
  const missingDigestBatch = await workspaces.durangoWorkspaceStatuses([
    { id: 't-1', path: workspace.path, name: workspace.name, repo },
  ]);
  assert.equal(missingDigestBatch.statuses['t-1']?.change?.checksPassed, undefined, 'missing editsDigest never certifies checks');

  await fs.writeFile(
    path.join(workspace.path, '.durango', 'change.json'),
    JSON.stringify({
      changeId: 'chg_test12345678',
      status: 'open',
      baseOid: '111',
      editsDigest: 'dig123',
      checked: { digest: 'dig123', baseOid: '000', commands: { 'durango-code-desktop': 'bun test' }, at: new Date().toISOString() },
    })
  );
  const mismatchedBaseBatch = await workspaces.durangoWorkspaceStatuses([
    { id: 't-1', path: workspace.path, name: workspace.name, repo },
  ]);
  assert.equal(mismatchedBaseBatch.statuses['t-1']?.change?.checksPassed, undefined, 'mismatched baseOid never certifies checks');

  await fs.writeFile(
    path.join(workspace.path, '.durango', 'change.json'),
    JSON.stringify({
      changeId: 'chg_test12345678',
      status: 'open',
      baseOid: '000',
      editsDigest: 'dig123',
      checked: { digest: 'dig123', baseOid: '000', commands: { 'durango-code-desktop': 'bun test' }, at: new Date().toISOString() },
    })
  );
  const batch = await workspaces.durangoWorkspaceStatuses([
    { id: 't-1', path: workspace.path, name: workspace.name, repo },
  ]);
  assert.equal(batch.ok, true);
  assert.equal(batch.statuses['t-1']?.change?.changeId, 'chg_test12345678');
  assert.equal(batch.statuses['t-1']?.change?.checksPassed, true);
  assert.deepEqual(batch.statuses['t-1']?.change?.checkedTargets, ['durango-code-desktop']);
  await fs.rm(path.join(workspace.path, '.durango', 'change.json'), { force: true });

  // --- ws diff & rm --------------------------------------------------------------
  await fs.writeFile(path.join(workspace.workingDir, 'new.js'), 'export {};\n');
  const diff = await workspaces.diffDurangoWorkspace({ path: workspace.path });
  assert.equal(diff.ok, true, diff.error);
  assert.match(diff.status, /new\.js/, 'diffDurangoWorkspace reports untracked edits');
  const unknownDiff = await workspaces.diffDurangoWorkspace({ path: repo });
  assert.equal(unknownDiff.ok, false, 'diffDurangoWorkspace refuses unregistered paths');

  // --- Legacy debris inspection & safe cleanup -----------------------------------
  const legacyBackup = path.join(process.env.HOME, '.durango', 'legacy-backup');
  const riftsDir = path.join(repo, '.rifts');
  const decoyDir = path.join(testRoot, 'not-debris');
  const unrelatedRepo = path.join(testRoot, 'unrelated-repo');
  const unrelatedRifts = path.join(unrelatedRepo, '.rifts');
  const trackedRifts = path.join(plain, '.rifts');
  const symlinkParent = path.join(testRoot, 'symlink-parent');
  const symlinkRifts = path.join(symlinkParent, '.rifts');
  await fs.mkdir(legacyBackup, { recursive: true });
  await fs.writeFile(path.join(legacyBackup, 'saved.patch'), 'patch\n');
  await fs.mkdir(riftsDir, { recursive: true });
  await fs.writeFile(path.join(riftsDir, 'old.txt'), 'rift\n');
  await fs.mkdir(decoyDir, { recursive: true });
  await fs.mkdir(unrelatedRifts, { recursive: true });
  git(unrelatedRepo, 'init', '-q');
  await fs.writeFile(path.join(unrelatedRifts, 'data.txt'), 'keep\n');
  await fs.mkdir(trackedRifts, { recursive: true });
  await fs.writeFile(path.join(trackedRifts, 'tracked.txt'), 'tracked\n');
  git(plain, 'add', '.rifts/tracked.txt');
  git(plain, 'commit', '-q', '-m', 'track .rifts');
  await fs.mkdir(symlinkParent, { recursive: true });
  git(symlinkParent, 'init', '-q');
  await fs.symlink(decoyDir, symlinkRifts);

  const debris = await workspaces.inspectDurangoWorkspaceDebris({ trustedProjectPaths: [repo, plain, symlinkParent] });
  assert.equal(debris.ok, true);
  assert.deepEqual(
    debris.items.map((item) => item.kind).sort(),
    ['legacy-backup', 'rifts'],
    'tracked .rifts and symlinked .rifts are ignored while real legacy-backup and untracked .rifts are surfaced'
  );
  assert.equal(
    (await workspaces.cleanDurangoWorkspaceDebris({ targetPath: decoyDir, trustedProjectPaths: [repo] })).ok,
    false,
    'refuses arbitrary directory'
  );
  assert.equal(
    (await workspaces.cleanDurangoWorkspaceDebris({ targetPath: unrelatedRifts, trustedProjectPaths: [repo] })).ok,
    false,
    'refuses unrelated real .rifts directory outside trusted projects'
  );
  assert.equal(
    (await workspaces.cleanDurangoWorkspaceDebris({ targetPath: trackedRifts, trustedProjectPaths: [plain] })).ok,
    false,
    'refuses git-tracked .rifts directory'
  );
  assert.equal(
    (await workspaces.cleanDurangoWorkspaceDebris({ targetPath: symlinkRifts, trustedProjectPaths: [symlinkParent] })).ok,
    false,
    'refuses symlinked .rifts'
  );
  assert.ok(existsSync(decoyDir) && existsSync(unrelatedRifts) && existsSync(trackedRifts), 'protected dirs untouched');
  assert.equal(
    (await workspaces.cleanDurangoWorkspaceDebris({ targetPath: legacyBackup, trustedProjectPaths: [repo] })).ok,
    true
  );
  assert.equal(existsSync(legacyBackup), false);
  assert.equal(
    (await workspaces.cleanDurangoWorkspaceDebris({ targetPath: riftsDir, trustedProjectPaths: [repo] })).ok,
    true
  );
  assert.equal(existsSync(riftsDir), false);

  // Generation/fingerprint guard on removeDurangoWorkspace (including unstaged/untracked byte edits)
  const diffBeforeEdit = await workspaces.diffDurangoWorkspace({ path: workspace.path });
  assert.equal(diffBeforeEdit.ok, true);
  assert.ok(diffBeforeEdit.fingerprint);
  await fs.writeFile(path.join(workspace.workingDir, 'new.js'), 'export const changedAfterReview = true;\n');
  const editedAfterReview = await workspaces.removeDurangoWorkspace({
    name: workspace.name,
    repo,
    force: true,
    expectedPath: workspace.path,
    expectedFingerprint: diffBeforeEdit.fingerprint,
  });
  assert.equal(editedAfterReview.ok, false);
  assert.equal(editedAfterReview.changed, true, 'fingerprint detects content edits to already-untracked files');
  assert.ok(existsSync(workspace.path));
  const wrongGen = await workspaces.removeDurangoWorkspace({
    name: workspace.name,
    repo,
    force: true,
    expectedPath: workspace.path,
    expectedCreatedAt: '1999-01-01T00:00:00.000Z',
  });
  assert.equal(wrongGen.ok, false, 'refuses removal when registration createdAt does not match');
  assert.ok(existsSync(workspace.path));
  const wrongFp = await workspaces.removeDurangoWorkspace({
    name: workspace.name,
    repo,
    force: true,
    expectedPath: workspace.path,
    expectedFingerprint: 'stale-fingerprint',
  });
  assert.equal(wrongFp.ok, false);
  assert.equal(wrongFp.changed, true, 'refuses removal when workspace contents changed after review');
  assert.ok(existsSync(workspace.path));

  // --- ws rm ---------------------------------------------------------------------
  const refused = await workspaces.removeDurangoWorkspace({ name: workspace.name, repo });
  assert.equal(refused.ok, false);
  assert.equal(refused.unlanded, true, refused.error);
  assert.ok(existsSync(workspace.path), 'unlanded work is never removed without force');

  const removed = await workspaces.removeDurangoWorkspace({ name: workspace.name, repo, force: true });
  assert.equal(removed.ok, true, removed.error);
  assert.equal(existsSync(workspace.path), false);
  assert.deepEqual(workspaces.missingDurangoWorkspaces([workspace.path]), [workspace.path], 'threads release it');
  assert.deepEqual(await workspaces.removeDurangoWorkspace({ name: workspace.name, repo }), {
    ok: true,
    alreadyRemoved: true,
  });
  assert.equal((await workspaces.removeDurangoWorkspace({ name: 'test-ws-2', repo })).ok, true, 'clean workspace');

  // --- CLI sign-in -----------------------------------------------------------------
  assert.equal(await cli.readCliCredential(), null);
  assert.equal(cli.cliUsesOrigin('https://durango.sh/'), true);
  assert.equal(cli.cliUsesOrigin('https://code.durango.sh/'), true, 'the retired origin is the same backend');
  assert.equal(cli.cliUsesOrigin('http://localhost:3001'), false);
  const devSignIn = await cli.ensureCliSignedIn({ readSession: async () => null, origin: 'http://localhost:3001' });
  assert.equal(devSignIn.signedIn, false, 'a dev build never writes a credential the CLI would not use');
  const signedOut = await cli.ensureCliSignedIn({ readSession: async () => null, origin: 'https://durango.sh' });
  assert.equal(signedOut.needsSignIn, true);
  const credentials = path.join(process.env.HOME, '.config', 'durango-code', 'credentials.json');
  await fs.mkdir(path.dirname(credentials), { recursive: true });
  // As if an older `durango-code login` had run against the retired origin;
  // the value is never sent anywhere.
  await fs.writeFile(credentials, JSON.stringify({ 'https://code.durango.sh': { token: 'fake', user: null } }));
  const existing = await cli.ensureCliSignedIn({
    readSession: async () => {
      throw new Error('an existing CLI sign-in must not mint another token');
    },
    origin: 'https://durango.sh',
  });
  assert.deepEqual([existing.signedIn, existing.created], [true, false]);

  // --- M2: target inference & --target fallback ----------------------------------
  await fs.writeFile(
    path.join(repo, 'durango.toml'),
    [
      '[workspace]',
      'port_block = 10',
      '',
      '[target.app-web]',
      'roots = ["app"] # inline comment',
      '',
      '[target.multi-pkg]',
      'roots = [',
      '  "packages/core",',
      '  "app/sub",',
      ']',
      '',
      '[target.other]',
      'roots = ["other"]',
    ].join('\n')
  );
  assert.deepEqual(
    workspaces.inferDurangoTargetsForDir(repo, 'app'),
    ['app-web', 'multi-pkg'],
    'infers matching targets from single-line and multi-line roots'
  );
  assert.deepEqual(
    workspaces.inferDurangoTargetsForDir(repo, 'app/sub/nested'),
    ['app-web', 'multi-pkg'],
    'matches nested subdirectories of target roots'
  );
  assert.deepEqual(workspaces.inferDurangoTargetsForDir(repo, ''), [], 'empty relativeDir returns no targets');

  // Semver capability gating: 0.13.0 skips --target; >= 0.14.0 (or unknown) forwards --target and retries on Unknown option.
  assert.equal(workspaces.cliSupportsWorkspaceTargets('0.11.0'), false);
  assert.equal(workspaces.cliSupportsWorkspaceTargets('0.13.0'), false);
  assert.equal(workspaces.cliSupportsWorkspaceTargets('0.14.0'), true);
  assert.equal(workspaces.cliSupportsWorkspaceTargets('1.0.0'), true);
  assert.equal(workspaces.cliSupportsWorkspaceTargets(null), true, 'unknown/dev CLI version defaults to capable');
  assert.equal(workspaces.cliSupportsWorkspaceSync('0.13.0'), false);
  assert.equal(workspaces.cliSupportsWorkspaceSync('0.14.0'), true);

  const gated013Calls = [];
  const gated013Created = await workspaces.createDurangoWorkspace({
    projectPath: path.join(repo, 'app'),
    name: 'gated-013-ws',
    cliVersion: '0.13.0',
    cliRunner: async (args) => {
      gated013Calls.push(args);
      return {
        code: 0,
        stdout: '',
        stderr: '',
        json: {
          ok: true,
          workspace: {
            name: 'gated-013-ws',
            path: path.join(testRoot, 'fake-ws-013'),
            repo,
            portBase: 3190,
            portBlock: 10,
            createdAt: new Date().toISOString(),
          },
        },
      };
    },
  });
  assert.equal(gated013Created.ok, true);
  assert.equal(gated013Calls.length, 1);
  assert.equal(gated013Calls[0].includes('--target'), false, '0.13.0 capability gate omits --target');

  // Mock cliRunner with >= 0.14.0 verifies --target is passed first and retried without --target on Unknown option.
  const recordedCliCalls = [];
  const targetRetryCreated = await workspaces.createDurangoWorkspace({
    projectPath: path.join(repo, 'app'),
    name: 'target-retry-ws',
    threadId: 'thread_m4_a',
    cliVersion: '0.14.0',
    cliRunner: async (args) => {
      recordedCliCalls.push(args);
      if (args.includes('--target')) {
        return { code: 1, stdout: '', stderr: "Unknown option '--target'\n", json: null };
      }
      return {
        code: 0,
        stdout: '',
        stderr: '',
        json: {
          ok: true,
          workspace: {
            name: 'target-retry-ws',
            path: path.join(testRoot, 'fake-ws-dir'),
            repo,
            portBase: 3200,
            portBlock: 10,
            createdAt: new Date().toISOString(),
          },
        },
      };
    },
  });
  assert.equal(targetRetryCreated.ok, true);
  assert.equal(recordedCliCalls.length, 2, 'retries once without --target on Unknown option');
  assert.ok(recordedCliCalls[0].includes('--target'), 'first attempt passes --target on >= 0.14.0');
  assert.equal(recordedCliCalls[0][recordedCliCalls[0].indexOf('--target') + 1], 'app-web,multi-pkg');
  assert.equal(recordedCliCalls[1].includes('--target'), false, 'second attempt omits --target');

  // Real bundled CLI (0.14.0+) supports inferred --target cleanly.
  const realTargetWs1 = await workspaces.createDurangoWorkspace({
    projectPath: path.join(repo, 'app'),
    name: 'm4-worker-1',
    threadId: 'thread_swarm_1',
  });
  assert.equal(realTargetWs1.ok, true, realTargetWs1.error);
  const realTargetWs2 = await workspaces.createDurangoWorkspace({
    projectPath: path.join(repo, 'app'),
    name: 'm4-worker-2',
    threadId: 'thread_swarm_1',
  });
  assert.equal(realTargetWs2.ok, true, realTargetWs2.error);

  // --- M4 & M5: listThreadDurangoWorkspaces & listDurangoWorkspaces --------------
  // Ensure workspaces.json has threadId tagged on both workspaces (older CLIs may not persist DURANGO_THREAD_ID).
  const registryFile = path.join(process.env.HOME, '.durango', 'workspaces.json');
  const rawReg = JSON.parse(await fs.readFile(registryFile, 'utf8'));
  for (const entry of rawReg.workspaces) {
    if (entry.name === 'm4-worker-1' || entry.name === 'm4-worker-2') {
      entry.threadId = 'thread_swarm_1';
    }
  }
  await writeJsonAtomic(registryFile, rawReg);

  const threadListed = workspaces.listThreadDurangoWorkspaces({
    threadId: 'thread_swarm_1',
    projectPath: path.join(repo, 'app'),
  });
  assert.equal(threadListed.ok, true);
  assert.deepEqual(
    threadListed.workspaces.map((w) => w.name).sort(),
    ['m4-worker-1', 'm4-worker-2'],
    'discovers all registered workspaces for a threadId'
  );
  assert.equal(threadListed.workspaces[0].workingDir, path.join(threadListed.workspaces[0].path, 'app'));

  const fastList = await workspaces.listDurangoWorkspaces({ includeSizes: false });
  assert.equal(fastList.ok, true);
  assert.equal(fastList.workspaces.length, 2);
  const listedWorker1 = fastList.workspaces.find((w) => w.name === 'm4-worker-1');
  assert.ok(listedWorker1);
  assert.equal(listedWorker1.exists, true);
  assert.equal(listedWorker1.threadId, 'thread_swarm_1');
  assert.equal(listedWorker1.repoName, path.basename(repo));
  assert.deepEqual(listedWorker1.ports, [listedWorker1.portBase, listedWorker1.portBase + listedWorker1.portBlock - 1]);
  assert.equal(listedWorker1.sizeBytes, null, 'includeSizes:false skips du');

  const sizedList = await workspaces.listDurangoWorkspaces({ includeSizes: true });
  assert.equal(sizedList.ok, true);
  const sizedWorker1 = sizedList.workspaces.find((w) => w.name === 'm4-worker-1');
  assert.ok(
    process.platform === 'win32' || (typeof sizedWorker1.sizeBytes === 'number' && sizedWorker1.sizeBytes >= 0),
    'includeSizes:true hydrates apparent sizeBytes'
  );

  // --- M5: syncDurangoWorkspace (mock success/conflict/unsupported + real 0.14.0+) --
  const syncOk = await workspaces.syncDurangoWorkspace({
    path: realTargetWs1.workspace.path,
    name: 'm4-worker-1',
    repo,
    cliRunner: async (args) => {
      assert.deepEqual(args, ['ws', 'sync', 'm4-worker-1', '--repo', repo, '--json']);
      return {
        code: 0,
        stdout: '',
        stderr: '',
        json: { ok: true, upToDate: false, baseOid: 'abc123', previousBase: 'def456', branch: 'main', hints: ['bun install'] },
      };
    },
  });
  assert.equal(syncOk.ok, true);
  assert.equal(syncOk.upToDate, false);
  assert.equal(syncOk.baseOid, 'abc123');
  assert.deepEqual(syncOk.hints, ['bun install']);

  const syncConflict = await workspaces.syncDurangoWorkspace({
    path: realTargetWs1.workspace.path,
    name: 'm4-worker-1',
    repo,
    cliRunner: async () => ({
      code: 3,
      stdout: '',
      stderr: '',
      json: { ok: false, error: 'Rebase conflict', conflict: true, conflictFiles: ['app/index.js'] },
    }),
  });
  assert.equal(syncConflict.ok, false);
  assert.equal(syncConflict.conflict, true);
  assert.deepEqual(syncConflict.conflictFiles, ['app/index.js']);

  // Against the real bundled CLI (>= 0.14.0): ws sync runs end-to-end cleanly.
  const syncReal = await workspaces.syncDurangoWorkspace({
    path: realTargetWs1.workspace.path,
    name: 'm4-worker-1',
    repo,
  });
  assert.equal(syncReal.ok, true, `expected ok:true on bundled 0.14.0 CLI, got ${JSON.stringify(syncReal)}`);
  assert.equal(syncReal.upToDate, true, `expected upToDate:true on fresh workspace, got ${JSON.stringify(syncReal)}`);

  // Against an older CLI (< 0.14.0): returns unsupported:true cleanly.
  const syncUnsupported = await workspaces.syncDurangoWorkspace({
    path: realTargetWs1.workspace.path,
    name: 'm4-worker-1',
    repo,
    cliRunner: async () => ({
      code: 1,
      stdout: '',
      stderr: "Unknown ws command: sync\n",
      json: null,
    }),
  });
  assert.equal(syncUnsupported.ok, false);
  assert.equal(syncUnsupported.unsupported, true, `expected unsupported:true, got ${JSON.stringify(syncUnsupported)}`);

  // In-flight sync deduplication per canonical path + refusal while land is active.
  const syncSymlink = path.join(testRoot, 'm4-worker-1-link');
  await fs.symlink(realTargetWs1.workspace.path, syncSymlink);
  try {
    let syncRunnerCalls = 0;
    let releaseSync;
    const syncGate = new Promise((resolve) => {
      releaseSync = resolve;
    });
    const slowSyncRunner = async () => {
      syncRunnerCalls += 1;
      await syncGate;
      return { code: 0, stdout: '', stderr: '', json: { ok: true, upToDate: true } };
    };
    const [syncA, syncB] = await Promise.all([
      workspaces.syncDurangoWorkspace({
        path: realTargetWs1.workspace.path,
        name: 'm4-worker-1',
        repo,
        cliRunner: slowSyncRunner,
      }),
      (async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        const secondCall = workspaces.syncDurangoWorkspace({
          path: syncSymlink,
          name: 'm4-worker-1',
          repo,
          cliRunner: slowSyncRunner,
        });
        releaseSync();
        return secondCall;
      })(),
    ]);
    assert.equal(syncA.ok, true);
    assert.equal(syncB.ok, true);
    assert.equal(syncRunnerCalls, 1, 'overlapping syncs for the same canonical path share one in-flight run');

    let releaseLand;
    const landGate = new Promise((resolve) => {
      releaseLand = resolve;
    });
    const landPromise = workspaces.landDurangoWorkspace({
      path: realTargetWs1.workspace.path,
      cliRunner: async () => {
        await landGate;
        return { code: 0, stdout: '', stderr: '', json: { ok: true, changeId: 'chg_land123456' } };
      },
    });
    let syncDuringLandSpawned = 0;
    const refusedSync = await workspaces.syncDurangoWorkspace({
      path: syncSymlink,
      name: 'm4-worker-1',
      repo,
      cliRunner: async () => {
        syncDuringLandSpawned += 1;
        return { code: 0, stdout: '', stderr: '', json: { ok: true } };
      },
    });
    releaseLand();
    await landPromise;
    assert.equal(refusedSync.ok, false, 'refuses sync while land is active on the same canonical workspace');
    assert.equal(syncDuringLandSpawned, 0, 'does not spawn sync CLI while land is active');
  } finally {
    await fs.rm(syncSymlink, { force: true });
  }

  // --- P1 #4: resolveOpenableWorkspaceDir hardening ------------------------------
  const validOpen = workspaces.resolveOpenableWorkspaceDir(realTargetWs1.workspace.path);
  assert.equal(validOpen.ok, true, 'accepts registered workspace directory');
  assert.equal(validOpen.path, realTargetWs1.workspace.path);
  assert.equal(
    workspaces.resolveOpenableWorkspaceDir(repo).ok,
    false,
    'rejects unregistered directory (repo root)'
  );
  const regularFile = path.join(testRoot, 'not-a-dir.txt');
  await fs.writeFile(regularFile, 'secret\n');
  assert.equal(
    workspaces.resolveOpenableWorkspaceDir(regularFile).ok,
    false,
    'rejects unregistered regular file'
  );
  const fileSymlink = path.join(testRoot, 'link-to-file');
  await fs.symlink(regularFile, fileSymlink);
  // Even if a corrupt registry entry points at a file or symlink to a file, reject it.
  const regWithFile = JSON.parse(await fs.readFile(registryFile, 'utf8'));
  const origRegSnapshot = JSON.stringify(regWithFile);
  regWithFile.workspaces.push({ name: 'corrupt-file-entry', repo, path: fileSymlink, createdAt: new Date().toISOString() });
  await writeJsonAtomic(registryFile, regWithFile);
  assert.equal(
    workspaces.resolveOpenableWorkspaceDir(fileSymlink).ok,
    false,
    'rejects symlink to a regular file even when present in registry'
  );
  assert.equal(
    workspaces.resolveOpenableWorkspaceDir(regularFile).ok,
    false,
    'rejects regular file even when resolved via registry'
  );
  await writeJsonAtomic(registryFile, JSON.parse(origRegSnapshot));
  await fs.rm(fileSymlink, { force: true });
  await fs.rm(regularFile, { force: true });

  // --- P2 #6: Server-slot disambiguation by canonical path -----------------------
  const repoB = path.join(testRoot, 'repo-b');
  const wsRepoA = path.join(testRoot, 'ws-repo-a-same');
  const wsRepoB = path.join(testRoot, 'ws-repo-b-same');
  await fs.mkdir(repoB, { recursive: true });
  await fs.mkdir(wsRepoA, { recursive: true });
  await fs.mkdir(wsRepoB, { recursive: true });
  const regSameNames = JSON.parse(await fs.readFile(registryFile, 'utf8'));
  regSameNames.workspaces.push(
    { name: 'same-name', repo, repoName: 'repo-a', path: wsRepoA, portBase: 3400, portBlock: 10, createdAt: new Date().toISOString() },
    { name: 'same-name', repo: repoB, repoName: 'repo-b', path: wsRepoB, portBase: 3410, portBlock: 10, createdAt: new Date().toISOString() }
  );
  await writeJsonAtomic(registryFile, regSameNames);
  await writeJsonAtomic(slotsFile, {
    version: 1,
    running: [{ workspace: 'same-name', path: wsRepoA, ports: [3400, 3409], command: 'dev', pid: process.pid, childPid: null, startedAt: new Date().toISOString() }],
    queue: [],
  });
  const disambList = await workspaces.listDurangoWorkspaces({ includeSizes: false });
  assert.equal(disambList.workspaces.find((w) => w.path === wsRepoA)?.server, 'running', 'running path matches repo A');
  assert.equal(disambList.workspaces.find((w) => w.path === wsRepoB)?.server, null, 'same-named workspace in repo B is NOT marked running');
  assert.equal((await workspaces.durangoWorkspaceStatus({ path: wsRepoA, name: 'same-name', repo })).server, 'running');
  assert.equal((await workspaces.durangoWorkspaceStatus({ path: wsRepoB, name: 'same-name', repo: repoB })).server, null);
  const disambBatch = await workspaces.durangoWorkspaceStatuses([
    { id: 'a', path: wsRepoA, name: 'same-name', repo },
    { id: 'b', path: wsRepoB, name: 'same-name', repo: repoB },
  ]);
  assert.equal(disambBatch.statuses.a?.server, 'running');
  assert.equal(disambBatch.statuses.b?.server, null);
  await writeJsonAtomic(slotsFile, { version: 1, running: [], queue: [] });
  await writeJsonAtomic(registryFile, JSON.parse(origRegSnapshot));
  await fs.rm(wsRepoA, { recursive: true, force: true });
  await fs.rm(wsRepoB, { recursive: true, force: true });
  await fs.rm(repoB, { recursive: true, force: true });

  // --- P2 #11: Shared in-flight dirSizeBytes deduplication & concurrency cap <= 4 -
  const sizeDirs = [];
  for (let i = 0; i < 6; i += 1) {
    const dir = path.join(testRoot, `size-ws-${i}`);
    await fs.mkdir(dir, { recursive: true });
    sizeDirs.push(dir);
  }
  const regForSizes = {
    workspaces: sizeDirs.map((dir, i) => ({
      name: `size-ws-${i}`,
      repo,
      repoName: 'repo',
      path: dir,
      portBase: 3500 + i * 10,
      portBlock: 10,
      createdAt: new Date().toISOString(),
    })),
  };
  await writeJsonAtomic(registryFile, regForSizes);
  let activeSizes = 0;
  let maxConcurrentSizes = 0;
  const sizeCallsByPath = new Map();
  const mockSizeRunner = async (dirPath) => {
    activeSizes += 1;
    maxConcurrentSizes = Math.max(maxConcurrentSizes, activeSizes);
    sizeCallsByPath.set(dirPath, (sizeCallsByPath.get(dirPath) ?? 0) + 1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    activeSizes -= 1;
    return 4096;
  };
  const [sizeRes1, sizeRes2, sizeRes3] = await Promise.all([
    workspaces.listDurangoWorkspaces({ includeSizes: true, sizeRunner: mockSizeRunner }),
    workspaces.listDurangoWorkspaces({ includeSizes: true, sizeRunner: mockSizeRunner }),
    workspaces.listDurangoWorkspaces({ includeSizes: true, sizeRunner: mockSizeRunner }),
  ]);
  assert.equal(sizeRes1.workspaces.every((w) => w.sizeBytes === 4096), true);
  assert.equal(sizeRes2.workspaces.every((w) => w.sizeBytes === 4096), true);
  assert.equal(sizeRes3.workspaces.every((w) => w.sizeBytes === 4096), true);
  assert.equal(sizeCallsByPath.size, 6, 'each of the 6 workspaces scanned');
  for (const [dir, count] of sizeCallsByPath.entries()) {
    assert.equal(count, 1, `expected deduplicated single size scan for ${dir}, got ${count}`);
  }
  assert.ok(maxConcurrentSizes <= 4, `expected global dir-size concurrency <= 4, got ${maxConcurrentSizes}`);
  await writeJsonAtomic(registryFile, JSON.parse(origRegSnapshot));
  for (const dir of sizeDirs) await fs.rm(dir, { recursive: true, force: true });

  // --- M8: Direct Durango Source HTTP fetch (zero CLI spawns + fallback) ----------
  git(repo, 'config', 'orion.cloudrepoid', 'repo_direct_test_1');
  // Source destinations are separate from local Git branches and dependency
  // targets. Older CLIs that ignore arguments must never receive a write.
  {
    const repoId = 'repo_direct_test_1';
    const targetBranch = 'release/2026';
    const baseOid = git(repo, 'rev-parse', 'HEAD');
    const calls = [];
    const oldRunner = async (args) => {
      calls.push(args);
      return { code: 0, json: { ok: true } };
    };
    const wsRequest = {
      projectPath: repo, expectedRepoId: repoId, name: 'source-target', targetBranch, targets: ['app-web'],
      threadId: 'thread-1', targetBaseOid: baseOid,
    };
    const changeRequest = { projectPath: repo, repoId, targetBranch, title: '--snapshot', description: 'Release changes' };
    assert.equal((await workspaces.createDurangoWorkspace({ ...wsRequest, cliRunner: oldRunner })).ok, false);
    await assert.rejects(source.createSourceChange(changeRequest, { cliRunner: oldRunner }), /Update Durango Code/);
    assert.equal((await workspaces.createDurangoWorkspace({ ...wsRequest, expectedRepoId: 'other', cliRunner: oldRunner })).ok, false);
    assert.deepEqual(calls, Array(2).fill(['branch', 'capabilities', '--json']));
    const cliRunner = async (args, opts) => {
      if (args[0] === 'branch') return { code: 0, json: { ok: true, targetBranch: true, workspaceTargetBase: true } };
      assert.equal(args[args.indexOf('--target-branch') + 1], targetBranch);
      assert.ok(!args.includes('--branch'));
      if (args[0] === 'ws' && args[1] === 'new') {
        assert.equal(opts.env.DURANGO_THREAD_ID, 'thread-1');
        assert.equal(args[args.indexOf('--target') + 1], 'app-web');
        assert.equal(args[args.indexOf('--base') + 1], baseOid);
        assert.ok(!args.includes('--from'));
        return { code: 0, json: { ok: true, workspace: { ...workspace, targetBranch, baseOid } } };
      }
      if (args[0] === 'change') {
        assert.equal(opts.cwd, repo);
        assert.ok(args.includes('--no-auto-land') && args.includes('--title=--snapshot'));
        assert.ok(!args.includes('--no-checks') && !args.includes('--snapshot'));
        return { code: 0, json: { ok: true, repoId, change: { branch: targetBranch, changeId: 'chg_release0001' } } };
      }
      return { code: 0, json: { ok: true, branch: targetBranch } };
    };
    const result = await workspaces.createDurangoWorkspace({ ...wsRequest, cliRunner });
    assert.equal(result.workspace.targetBranch, targetBranch);
    assert.equal(result.workspace.baseOid, baseOid);
    const env = { DURANGO_CODE_TOKEN: 'fixture' };
    const refs = { canWrite: true, branchOperations: true, defaultBranch: 'trunk', branches: [{ name: 'trunk', oid: baseOid }] };
    const fetchImpl = async (url, init) => {
      assert.ok(url.endsWith('/api/repos/repo_direct_test_1/branches'));
      if (init.method === 'GET') return { ok: true, json: async () => refs };
      assert.deepEqual(JSON.parse(init.body), { name: targetBranch, from: 'trunk', expectedFromOid: baseOid });
      return { ok: true, json: async () => ({ branch: { name: targetBranch, oid: baseOid } }) };
    };
    const checkout = { projectPath: repo, repoId };
    const branches = await source.sourceBranches(checkout, { env, fetchImpl, cliRunner });
    assert.equal(branches.canTarget, true);
    assert.equal(branches.defaultBranch, 'trunk');
    const request = { ...checkout, name: targetBranch, from: 'trunk', expectedFromOid: baseOid };
    assert.equal((await source.createSourceBranch(request, { env, fetchImpl, cliRunner })).branch.name, targetBranch);
    await assert.rejects(source.createSourceBranch({ ...request, name: '--help' }, { env, fetchImpl }), /valid short/);
    await assert.rejects(source.createSourceBranch({ ...request, repoId: 'stale' }, { env, fetchImpl }), /checkout changed/);
    assert.equal((await source.createSourceChange(changeRequest, { cliRunner })).branch, targetBranch);
    for (const policy of [{ canWrite: false }, { branchOperations: false }, { branchOperations: undefined }]) {
      const readonly = await source.sourceBranches(checkout, {
        env, cliRunner, fetchImpl: async () => ({ ok: true, json: async () => ({ ...refs, ...policy }) }),
      });
      assert.equal(readonly.canTarget, false);
      assert.equal(readonly.canIntegrate, false);
      assert.equal(readonly.branches[0].name, 'trunk');
      assert.ok(readonly.writeNotice);
    }

    // A missing branch API must not prevent a regular default workspace,
    // or authorize writes, handovers, or a silent switch from a pinned branch.
    const picker = { ...checkout, forWorkspace: true };
    const legacyRepo = {
      repo: { id: repoId, role: 'owner', defaultBranch: 'trunk' },
      refs: [{ name: 'refs/heads/' + targetBranch, oid: 'a'.repeat(40) }, { name: 'refs/heads/trunk', oid: baseOid }],
    };
    const legacyFetch = async (url) => {
      if (url.endsWith('/branches')) return new Response('Not found', { status: 404 });
      assert.ok(url.endsWith('/api/git/repos/' + repoId));
      return Response.json(legacyRepo);
    };
    const legacy = { env, fetchImpl: legacyFetch, cliRunner: async () => ({ code: 1 }) };
    const fallback = await source.sourceBranches(picker, legacy);
    assert.equal(fallback.defaultOnly, true);
    assert.deepEqual(fallback.branches, [{ name: 'trunk', oid: baseOid }]);
    assert.equal(fallback.canTarget, false);
    assert.equal(fallback.canIntegrate, false);
    await assert.rejects(source.sourceBranches(checkout, legacy), /404/);
    await assert.rejects(source.verifyPendingSourceTarget(repo, { branch: targetBranch, repoId }, legacy), /404/);
    for (const status of [401, 403, 500]) {
      await assert.rejects(source.sourceBranches(picker, {
        ...legacy, fetchImpl: async () => new Response('', { status }),
      }), new RegExp(String(status)));
    }
    await assert.rejects(source.sourceBranches(picker, {
      ...legacy, fetchImpl: async (url) => url.endsWith('/branches') ? legacyFetch(url) : Response.json({ ...legacyRepo, refs: [] }),
    }), /verify the default/);
    const defaultRequest = {
      ...legacy, name: 'default-only', projectPath: repo, expectedRepoId: repoId, defaultTarget: true, targetBranch: 'trunk',
      cliRunner: async (args) => {
        if (args[0] === 'branch') return { code: 1 };
        assert.deepEqual(args.slice(0, 2), ['ws', 'new']);
        assert.ok(!args.includes('--target-branch') && !args.includes('--base'));
        return { code: 0, json: { ok: true, workspace: { ...workspace, baseOid } } };
      },
    };
    assert.equal((await workspaces.createDurangoWorkspace(defaultRequest)).ok, true);
    assert.equal((await workspaces.createDurangoWorkspace({ ...defaultRequest, targetBranch })).ok, false);
    assert.equal((await workspaces.createDurangoWorkspace({ ...defaultRequest, targetBaseOid: baseOid })).ok, false);
    legacyRepo.refs[1].oid = 'b'.repeat(40);
    const stale = await workspaces.createDurangoWorkspace({
      ...defaultRequest,
      cliRunner: async (args) => args[1] === 'rm' ? { code: 0, json: { ok: true } } : defaultRequest.cliRunner(args),
    });
    assert.equal(stale.ok, false, 'a legacy CLI cannot start on stale local HEAD');
    legacyRepo.refs[1].oid = baseOid;
    legacyRepo.repo.role = 'read';
    assert.equal((await source.sourceBranches(picker, legacy)).defaultOnly, false);
    assert.equal((await workspaces.createDurangoWorkspace(defaultRequest)).ok, false);
    assert.equal((await source.sourceBranches(picker, { env, fetchImpl, cliRunner })).defaultOnly, false);

    const reg = JSON.parse(origRegSnapshot);
    const item = reg.workspaces.find((ws) => ws.path === realTargetWs1.workspace.path);
    item.targetBranch = targetBranch;
    await writeJsonAtomic(registryFile, reg);
    const wsInput = { name: item.name, path: item.path, repo, targetBranch };
    assert.equal((await workspaces.durangoWorkspaceStatus(wsInput)).targetBranch, targetBranch);
    assert.equal((await workspaces.workspaceHandoverDestination(item)).targetBranch, targetBranch);
    assert.equal((await workspaces.syncDurangoWorkspace({ ...wsInput, cliRunner })).ok, true);
    assert.equal((await workspaces.syncDurangoWorkspace({ ...wsInput, cliRunner: oldRunner })).ok, false);
    const changeId = 'chg_release0001';
    const localState = path.join(item.path, '.durango', 'change.json');
    await fs.mkdir(path.dirname(localState), { recursive: true });
    await writeJsonAtomic(localState, { changeId, repoId, status: 'open' });
    assert.equal((await workspaces.landDurangoWorkspace({ ...wsInput, cliRunner: oldRunner })).ok, false);
    assert.equal((await workspaces.landDurangoWorkspace({ ...wsInput, cliRunner, targetBranch: 'trunk' })).ok, false);
    assert.deepEqual(calls, Array(4).fill(['branch', 'capabilities', '--json']));
    const pruneCalls = [];
    const pruneRunner = async (args) => {
      if (args[0] === 'branch') return { code: 1 };
      pruneCalls.push(args);
      if (args.includes('--check-main')) return { code: 1, stderr: "Unknown option '--check-main'" };
      return { code: 0, json: { ok: true, removed: [] } };
    };
    assert.equal((await workspaces.pruneDurangoWorkspaces({
      keep: [repo], checkMain: true, dryRun: true, cliRunner: pruneRunner,
    })).ok, true);
    assert.equal(pruneCalls.length, 2);
    for (const args of pruneCalls) {
      assert.ok(args.includes(repo));
      assert.equal(args[args.indexOf(item.path) - 1], '--keep', 'legacy prune excludes a backport even on retry');
    }
    await writeJsonAtomic(registryFile, JSON.parse(origRegSnapshot));
    const lands = [];
    let capable = false;
    let branch = targetBranch;
    let defaultBranch = 'trunk';
    const runner = async (args) => {
      if (args[0] === 'branch') return { code: 0, json: { ok: true, targetBranch: capable } };
      assert.equal(args[0], 'land');
      lands.push(args);
      return { code: 0, json: { ok: true, changeId } };
    };
    const sourceOptions = {
      env, cliRunner: runner,
      fetchImpl: async (url) => {
        if (url.endsWith('/changes/' + changeId)) {
          return { ok: true, json: async () => ({ change: { changeId, branch, status: 'open' }, url: 'https://example.test' }) };
        }
        assert.ok(url.endsWith('/api/git/repos/' + repoId));
        return { ok: true, json: async () => ({ repo: { defaultBranch } }) };
      },
    };
    // No local branch pin, but Source holds a secondary change.
    const unpinned = { ...sourceOptions, repo, name: item.name, path: item.path, changeId };
    assert.equal((await workspaces.landDurangoWorkspace(unpinned)).ok, false);
    assert.equal((await workspaces.syncDurangoWorkspace(unpinned)).ok, false);
    assert.equal((await workspaces.landDurangoChange({ changeId, ...sourceOptions })).ok, false);
    assert.deepEqual(lands, []);
    capable = true;
    assert.equal((await workspaces.landDurangoWorkspace(unpinned)).ok, true);
    assert.deepEqual(lands.pop(), ['land', changeId, '--target-branch', targetBranch, '--json']);
    assert.equal((await workspaces.landDurangoWorkspace({ ...unpinned, targetBranch: 'trunk' })).ok, false);
    capable = false;
    branch = 'trunk';
    assert.equal((await workspaces.landDurangoWorkspace(unpinned)).ok, true);
    assert.deepEqual(lands.pop(), ['land', changeId, '--json']);
    await fs.rm(localState);
    const botLand = () => workspaces.landDurangoChange({ changeId, ...sourceOptions });
    assert.equal((await botLand()).ok, true);
    assert.deepEqual(lands.pop(), ['land', changeId, '--json']);
    defaultBranch = undefined;
    assert.equal((await botLand()).ok, false);
    defaultBranch = 'trunk';
    branch = targetBranch;
    assert.equal((await botLand()).ok, false, 'secondary change on another machine');
    capable = true;
    assert.equal((await botLand()).ok, true);
    assert.deepEqual(lands.pop(), ['land', changeId, '--target-branch', targetBranch, '--json']);
    branch = undefined;
    assert.equal((await botLand()).ok, false);
    assert.deepEqual(lands, []);
    await source.verifyPendingSourceTarget(repo, { repoId, branch: 'trunk' }, { env, fetchImpl, cliRunner });
    await assert.rejects(source.verifyPendingSourceTarget(repo, { repoId, branch: targetBranch }, { env, fetchImpl, cliRunner }), /selected Source branch/);
    await assert.rejects(source.verifyPendingSourceTarget(repo, { repoId: 'other', branch: 'trunk' }, { env, fetchImpl, cliRunner }), /checkout changed/);
    await assert.rejects(source.verifyPendingSourceTarget(repo, { repoId, branch: 'trunk' }, { env, fetchImpl, cliRunner: oldRunner }), /Update Durango Code/);
  }

  // Branch activity and integrations. The sole CLI invocation permitted
  // for a proposal is the offline feature probe. No silent checks or landing.
  {
    const repoId = 'repo_direct_test_1';
    const projectPath = repo;
    const env = { DURANGO_CODE_ORIGIN: 'https://example.test', DURANGO_CODE_TOKEN: 'fixture' };
    const page = 'https://example.test/source/me/project';
    const branch = 'release/+2026&later';
    const pair = { projectPath, repoId, source: 'trunk', target: branch };
    const sourceOid = '1'.repeat(40), baseOid = '2'.repeat(40), commitOid = '3'.repeat(40);
    const comparison = {
      source: { name: pair.source, oid: sourceOid }, target: { name: branch, oid: baseOid },
      ahead: 3, behind: 1, mergeBaseOid: '4'.repeat(40),
    };
    const changeId = 'chg_synthetic0001';
    const change = {
      kind: 'change', status: 'open', title: 'Integrate', changeId, baseOid, commitOid, branch,
      integration: { source: pair.source, sourceOid, operation: 'sync', requiredFastTargets: ['web', 'desktop'] },
    };
    let body = comparison;
    let status = 200;
    const requests = [];
    const options = {
      env,
      cliRunner: async (args) => {
        assert.deepEqual(args, ['branch', 'capabilities', '--json']);
        return { code: 0, json: { ok: true, branchIntegrations: true, targetBranch: true } };
      },
      fetchImpl: async (raw, init) => {
        const url = new URL(raw);
        assert.equal(url.origin, env.DURANGO_CODE_ORIGIN);
        assert.equal(init.headers.authorization, 'Bearer fixture');
        if (url.pathname === `/api/git/repos/${repoId}`) return { ok: true, json: async () => ({ repo: { webUrl: page } }) };
        assert.ok(url.pathname.startsWith(`/api/repos/${repoId}/`));
        requests.push({ url, ...init });
        return { ok: status === 200, status, json: async () => body };
      },
    };
    assert.deepEqual((await activity.compareSourceBranches(pair, options)).comparison, comparison);
    const compare = requests.pop();
    assert.equal(compare.url.searchParams.get('source'), 'trunk');
    assert.equal(compare.url.searchParams.get('target'), branch);
    assert.ok(compare.url.pathname.endsWith('/branches/compare'));
    body = { ...comparison, source: comparison.target };
    await assert.rejects(activity.compareSourceBranches(pair, options), /different/);
    const proposal = { ...pair, expectedSourceOid: sourceOid, expectedTargetOid: baseOid, title: 'Integrate',
      description: 'Pull updates', publicDescription: 'Public summary', operation: 'sync' };
    requests.length = 0;
    const old = { ...options, cliRunner: async () => ({ code: 0, json: { ok: true } }) };
    await assert.rejects(activity.integrateSourceBranches(proposal, old), /Update Durango Code/);
    await assert.rejects(source.createSourceBranch({
      projectPath, repoId, name: 'new', from: 'trunk', expectedFromOid: sourceOid,
    }, old), /Update Durango Code/);
    await assert.rejects(activity.integrateSourceBranches({ ...proposal, repoId: 'other' }, options), /checkout changed/);
    await assert.rejects(activity.integrateSourceBranches({ ...proposal, expectedTargetOid: 'HEAD' }, options), /Compare/);
    await assert.rejects(activity.integrateSourceBranches({ ...proposal, source: branch }, options), /different/);
    assert.equal(requests.length, 0);
    for (const operation of ['merge', 'sync']) {
      body = { change: { ...change, integration: { ...change.integration, operation } } };
      const { entry } = await activity.integrateSourceBranches({ ...proposal, operation }, options);
      assert.equal(entry.url, `${page}/changes/${changeId}?branch=${encodeURIComponent(branch)}`);
      assert.deepEqual(entry.integration.requiredFastTargets, ['web', 'desktop']);
      const request = requests.pop();
      assert.equal(request.method, 'POST');
      assert.ok(request.url.pathname.endsWith('/branches/integrate'));
      assert.deepEqual(JSON.parse(request.body), {
        expectedSourceOid: sourceOid, expectedTargetOid: baseOid, source: 'trunk', target: branch,
        title: proposal.title, description: proposal.description, publicDescription: proposal.publicDescription, operation,
      });
    }
    assert.equal(requests.length, 0);
    for (const invalid of [{ branch: 'trunk' }, { baseOid: commitOid }, { status: 'queued' },
      { integration: { ...change.integration, sourceOid: baseOid } }, { integration: null }]) {
      body = { change: { ...change, ...invalid } };
      await assert.rejects(activity.integrateSourceBranches(proposal, options), /Could not verify/);
    }
    status = 409;
    body = { code: 'conflict', error: 'Resolve conflicts.', conflictFiles: ['index.js'] };
    await assert.rejects(activity.integrateSourceBranches(proposal, options), /index.js/);
    body = { code: 'branch_moved', error: 'A branch moved. Refresh and try again.' };
    await assert.rejects(activity.integrateSourceBranches(proposal, options), /branch moved/);
    status = 503;
    body = { code: 'branch_operations_unavailable', error: 'Writes disabled.' };
    await assert.rejects(activity.integrateSourceBranches(proposal, options), { message: 'Writes disabled.' });
    status = 200;
    const read = (view, cursor) => activity.sourceActivity({ projectPath, repoId, branch, view, cursor }, old);
    body = { changes: [{ ...change, checks: [
      { kind: 'fast', oid: baseOid, target: 'desktop', status: 'passed' },
      { kind: 'fast', oid: commitOid, changeId: 'chg_other', target: 'desktop', status: 'passed' },
      { kind: 'fast', oid: commitOid, target: 'web', status: 'passed' },
    ] }], nextCursor: 'page' };
    const changes = await read('changes', 'after');
    assert.equal(changes.next, 'page');
    assert.deepEqual(changes.entries[0].passed, ['web']);
    const list = requests.pop();
    assert.equal(list.url.searchParams.get('branch'), branch);
    assert.equal(list.url.searchParams.get('cursor'), 'after');
    body = { branch, train: { active: true, phase: 'checking' }, departure: [change], queued: [change] };
    const queue = await read('queue');
    assert.equal(queue.phase, 'checking');
    assert.equal(queue.entries.length, 1);
    assert.equal(queue.entries[0].departing, true);
    const train = requests.pop();
    assert.equal(train.url.searchParams.get('branch'), branch);
    assert.equal(train.headers['X-Durango-Train-Integrations'], '1');
    const emptyTrain = { train: { active: true, phase: 'deploying' }, departure: [], queued: [] };
    body = { ...emptyTrain, branch: 'trunk' };
    await assert.rejects(read('queue'), /different branch/);
    body = { ...emptyTrain, branch, train: { active: true } };
    await assert.rejects(read('queue'), /invalid train/);
    body = emptyTrain;
    const legacyQueue = (name) => activity.sourceActivity({ projectPath, repoId, branch: name, view: 'queue' }, {
      ...old, fetchImpl: (url, init) => url.endsWith('/branches')
        ? Promise.resolve({ ok: true, json: async () => ({ defaultBranch: 'trunk' }) })
        : old.fetchImpl(url, init),
    });
    await assert.rejects(legacyQueue(branch), /different branch/);
    assert.equal((await legacyQueue('trunk')).phase, 'deploying', 'legacy train only for a verified default');
    body = { commits: [{ branch, title: 'One', oid: commitOid, seq: 1 }], nextBefore: null };
    assert.equal((await read('history', 2)).entries[0].url, `${page}/commit/r1?branch=${encodeURIComponent(branch)}`);
    const history = requests.pop();
    assert.equal(history.url.searchParams.get('branch'), branch);
    assert.equal(history.url.searchParams.get('before'), '2');
    const wrong = { ...change, branch: 'trunk' };
    body = { branch, commits: [wrong], changes: [wrong], train: { active: false }, queued: [wrong], departure: [] };
    for (const view of ['changes', 'queue', 'history']) await assert.rejects(read(view), /different branch/);
  }

  await fs.mkdir(path.join(realTargetWs1.workspace.path, '.durango'), { recursive: true });
  await fs.writeFile(
    path.join(realTargetWs1.workspace.path, '.durango', 'change.json'),
    JSON.stringify({ changeId: 'chg_direct123456', status: 'open' })
  );

  const fetchCalls = [];
  const mockFetch = async (url, init) => {
    fetchCalls.push({ url: String(url), auth: init?.headers?.authorization });
    if (String(url).includes('/api/repos/repo_direct_test_1/changes/chg_direct123456')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          change: {
            changeId: 'chg_direct123456',
            status: 'landed',
            title: 'Direct HTTP change',
            rejection: null,
          },
        }),
      };
    }
    if (String(url).includes('/api/git/repos/repo_direct_test_1')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          repo: { webUrl: 'https://durango.sh/source/complexia/durango/' },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
  };

  let cliSpawnedDuringDirect = 0;
  const directStatus = await workspaces.durangoWorkspaceStatus({
    path: realTargetWs1.workspace.path,
    name: 'm4-worker-1',
    repo,
    remote: true,
    fetchImpl: mockFetch,
    cliRunner: async () => {
      cliSpawnedDuringDirect += 1;
      throw new Error('CLI must not spawn when direct HTTP succeeds');
    },
  });
  assert.equal(cliSpawnedDuringDirect, 0, 'zero CLI spawns on direct HTTP fetch');
  assert.equal(directStatus.change?.status, 'landed');
  assert.equal(directStatus.change?.title, 'Direct HTTP change');
  assert.equal(
    directStatus.change?.url,
    'https://durango.sh/source/complexia/durango/changes/chg_direct123456',
    'change URL matches cli/orion changeUrl format'
  );
  assert.equal(fetchCalls[0].auth, 'Bearer fake', 'uses saved credential from retired equivalent origin');
  assert.equal(fetchCalls.length, 2, 'fetches change detail + repo webUrl once');

  // Second call reuses cached repo webUrl (only 1 fetch call).
  fetchCalls.length = 0;
  const directStatus2 = await workspaces.durangoWorkspaceStatus({
    path: realTargetWs1.workspace.path,
    name: 'm4-worker-1',
    repo,
    remote: true,
    fetchImpl: mockFetch,
    cliRunner: async () => {
      throw new Error('CLI must not spawn');
    },
  });
  assert.equal(fetchCalls.length, 1, 'repo webUrl is cached across subsequent direct fetches');
  assert.equal(directStatus2.change?.url, 'https://durango.sh/source/complexia/durango/changes/chg_direct123456');

  // Missing credentials falls back cleanly to cliRunner.
  let fallbackCalls = 0;
  const fallbackStatus = await workspaces.durangoWorkspaceStatus({
    path: realTargetWs1.workspace.path,
    name: 'm4-worker-1',
    repo,
    remote: true,
    env: { DURANGO_CODE_CONFIG_DIR: path.join(testRoot, 'empty-config-dir') },
    fetchImpl: mockFetch,
    cliRunner: async (args) => {
      fallbackCalls += 1;
      assert.deepEqual(args, ['change', 'show', 'chg_direct123456', '--json']);
      return {
        code: 0,
        stdout: '',
        stderr: '',
        json: {
          ok: true,
          url: 'https://durango.sh/repos/repo_direct_test_1/changes/chg_direct123456',
          change: { status: 'queued', title: 'Fallback title' },
        },
      };
    },
  });
  assert.equal(fallbackCalls, 1, 'falls back to CLI when credentials are missing');
  assert.equal(fallbackStatus.change?.status, 'queued');
  assert.equal(fallbackStatus.change?.title, 'Fallback title');

  // P2 #7: HTTP 404 invalidates cached repoId and retries once if git config changed
  // (using git's real last-value-wins precedence via `git config --add`).
  git(repo, 'config', '--add', 'orion.cloudrepoid', 'repo_direct_test_2');
  const retry404Urls = [];
  const retry404Fetch = async (url) => {
    retry404Urls.push(String(url));
    if (String(url).includes('/api/repos/repo_direct_test_1/changes/chg_direct123456')) {
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    }
    if (String(url).includes('/api/repos/repo_direct_test_2/changes/chg_direct123456')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          url: 'https://durango.sh/source/complexia/durango-v2/changes/chg_direct123456',
          change: { changeId: 'chg_direct123456', status: 'open', title: 'Retried after 404' },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
  };
  const retriedDirect = await workspaces.fetchDurangoChangeDirect({
    workspacePath: realTargetWs1.workspace.path,
    repoPath: repo,
    changeId: 'chg_direct123456',
    fetchImpl: retry404Fetch,
  });
  assert.equal(retriedDirect.ok, true, 'HTTP 404 invalidates stale repoId cache and retries with new git config value');
  assert.equal(retriedDirect.repoId, 'repo_direct_test_2', 'git config --get uses last-value-wins precedence');
  assert.equal(retriedDirect.change?.title, 'Retried after 404');
  assert.equal(retry404Urls.length, 2, 'retries HTTP fetch once after refreshing repoId');

  // If 404 occurs and repoId has NOT changed, falls through cleanly to CLI fallback.
  const unchanged404 = await workspaces.fetchDurangoChangeDirect({
    workspacePath: realTargetWs1.workspace.path,
    repoPath: repo,
    changeId: 'chg_direct123456',
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ error: 'not found' }) }),
  });
  assert.equal(unchanged404.ok, false);
  assert.equal(unchanged404.fallback, true, '404 with unchanged repoId falls back to CLI');

  // --- M8 & P2 #10: Event-driven ~/.durango/ watcher + directory replacement -----
  const watchEvents = [];
  const stopWatch = workspaces.startDurangoWorkspaceWatch(
    (payload) => {
      watchEvents.push(payload);
    },
    { debounceMs: 60, revalidateMs: 80 }
  );
  try {
    // Emit rapid burst of atomic renames -> should debounce cleanly into event(s).
    await writeJsonAtomic(slotsFile, { version: 1, running: [], queue: [] });
    await writeJsonAtomic(registryFile, rawReg);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.ok(watchEvents.length >= 1, `expected debounced watch event, got ${watchEvents.length}`);
    assert.ok(watchEvents.length <= 2, `expected debounced events, got ${watchEvents.length}`);

    // Replace ~/.durango with a new directory (different inode): revalidation reattaches & emits refresh.
    const countBeforeReplace = watchEvents.length;
    const durangoDir = path.join(process.env.HOME, '.durango');
    const replacedDir = path.join(process.env.HOME, '.durango-old');
    await fs.rename(durangoDir, replacedDir);
    await fs.mkdir(durangoDir, { recursive: true });
    await writeJsonAtomic(registryFile, rawReg);
    await writeJsonAtomic(slotsFile, { version: 1, running: [], queue: [] });
    await fs.rm(replacedDir, { recursive: true, force: true });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(
      watchEvents.length > countBeforeReplace,
      'watcher detects ~/.durango directory replacement (dev/ino change), reattaches, and emits refresh'
    );
  } finally {
    stopWatch();
  }
  const countAfterStop = watchEvents.length;
  await writeJsonAtomic(slotsFile, { version: 1, running: [], queue: [] });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(watchEvents.length, countAfterStop, 'stopped watcher emits no further events');

  // --- Shared seeds, binary cache & extended debris inspection/cleanup ---------
  const durangoHomeDir = path.join(process.env.HOME, '.durango');
  const seedsDir = path.join(durangoHomeDir, 'seeds');
  const fakeSeedDir = path.join(seedsDir, 'demo-seed-1234567890ab');
  await fs.mkdir(path.join(fakeSeedDir, 'node_modules'), { recursive: true });
  await fs.writeFile(
    path.join(fakeSeedDir, '.durango-seed.json'),
    JSON.stringify({
      version: 1,
      repo: '/nonexistent/deleted-repo',
      repoName: 'deleted-repo',
      updatedAt: new Date().toISOString(),
      entries: { node_modules: { lockfileHash: 'abc', updatedAt: new Date().toISOString(), source: 'base' } },
    })
  );
  const binCacheDir = path.join(durangoHomeDir, 'cache', 'binaries');
  await fs.mkdir(path.join(binCacheDir, 'electron-39.2.0-darwin-arm64', 'dist'), { recursive: true });
  await fs.writeFile(path.join(binCacheDir, 'electron-39.2.0-darwin-arm64', 'dist', 'electron'), 'bin');

  const cacheInfo = await workspaces.inspectDurangoWorkspaceCaches({ includeSizes: true });
  assert.equal(cacheInfo.ok, true);
  assert.equal(cacheInfo.seeds.length, 1);
  assert.equal(cacheInfo.seeds[0].repoName, 'deleted-repo');
  assert.equal(cacheInfo.seeds[0].repoExists, false);
  assert.equal(cacheInfo.binaryCache.exists, true);
  assert.equal(cacheInfo.binaryCache.entryCount, 1);

  // Refresh seed rejects unknown/older CLI gracefully & deduplicates concurrent calls
  const oldSeedRefresh = await workspaces.refreshDurangoWorkspaceSeed({
    repoPath: repo,
    trustedProjectPaths: [repo],
    cliVersion: '0.13.0',
  });
  assert.equal(oldSeedRefresh.ok, false);
  assert.equal(oldSeedRefresh.unsupported, true);

  let seedCalls = 0;
  const fakeSeedRunner = async () => {
    seedCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 40));
    return { code: 0, json: { ok: true, repo, repoName: 'repo', results: [{ action: 'updated' }] }, stdout: '', stderr: '' };
  };
  const [sr1, sr2] = await Promise.all([
    workspaces.refreshDurangoWorkspaceSeed({ repoPath: repo, trustedProjectPaths: [repo], cliRunner: fakeSeedRunner }),
    workspaces.refreshDurangoWorkspaceSeed({ repoPath: repo, trustedProjectPaths: [repo], cliRunner: fakeSeedRunner }),
  ]);
  assert.equal(seedCalls, 1, 'concurrent seed refreshes for same repo coalesce');
  assert.equal(sr1.ok, true);
  assert.equal(sr2.ok, true);

  // Orphan seed cleanup & binary cache cleanup
  const orphanClean = await workspaces.cleanDurangoWorkspaceSeed({ seedDir: fakeSeedDir });
  assert.equal(orphanClean.ok, true);
  assert.equal(existsSync(fakeSeedDir), false);
  const binClean = await workspaces.cleanDurangoBinaryCache();
  assert.equal(binClean.ok, true);
  assert.equal(existsSync(binCacheDir), false);

  // Extended debris: release-cache, stale-tmp, empty-ws-dirs
  const releaseDir = path.join(durangoHomeDir, 'release');
  await fs.mkdir(releaseDir, { recursive: true });
  await fs.writeFile(path.join(releaseDir, 'deploy-1.0.log'), 'old release log');
  const staleTmpPath = path.join(durangoHomeDir, 'server-slots.json.999999.1700000000000.tmp');
  await fs.writeFile(staleTmpPath, '{}');
  const oldTime = new Date(Date.now() - 10 * 60_000);
  await fs.utimes(staleTmpPath, oldTime, oldTime);
  const emptyWsDir = path.join(durangoHomeDir, 'ws', 'empty-unused-repo');
  await fs.mkdir(emptyWsDir, { recursive: true });

  const debrisScan = await workspaces.inspectDurangoWorkspaceDebris({ trustedProjectPaths: [repo] });
  assert.equal(debrisScan.ok, true);
  const debrisKinds = debrisScan.items.map((item) => item.kind);
  assert.ok(debrisKinds.includes('release-cache'), `expected release-cache in ${JSON.stringify(debrisKinds)}`);
  assert.ok(debrisKinds.includes('stale-tmp'), `expected stale-tmp in ${JSON.stringify(debrisKinds)}`);
  assert.ok(debrisKinds.includes('empty-ws-dirs'), `expected empty-ws-dirs in ${JSON.stringify(debrisKinds)}`);

  for (const kind of ['release-cache', 'stale-tmp', 'empty-ws-dirs']) {
    const item = debrisScan.items.find((d) => d.kind === kind);
    const cleaned = await workspaces.cleanDurangoWorkspaceDebris({ targetPath: item.path, trustedProjectPaths: [repo] });
    assert.equal(cleaned.ok, true, `expected ${kind} cleanup to succeed: ${JSON.stringify(cleaned)}`);
  }
  assert.equal(existsSync(releaseDir), false);
  assert.equal(existsSync(staleTmpPath), false);
  assert.equal(existsSync(emptyWsDir), false);

  // serveRuns canonicalizes symlinked workspace paths via realpath so serve/stop match.
  {
    const realWsDir = path.join(testRoot, 'ws-serve-real');
    const symlinkWsDir = path.join(testRoot, 'ws-symlink-alias');
    await fs.mkdir(realWsDir, { recursive: true });
    await fs.symlink(realWsDir, symlinkWsDir);
    let duplicateExited = false;
    const servedReal = workspaces.serveDurangoWorkspace({
      path: realWsDir,
      name: 'm4-worker-1',
      repo,
    });
    assert.equal(servedReal.ok, true, `serveDurangoWorkspace failed: ${JSON.stringify(servedReal)}`);
    // Starting again via symlink alias must hit the same canonical key and not spawn a duplicate.
    const servedAlias = workspaces.serveDurangoWorkspace({
      path: symlinkWsDir,
      name: 'm4-worker-1',
      repo,
      onExit: () => {
        duplicateExited = true;
      },
    });
    assert.equal(servedAlias.ok, true);
    await workspaces.stopDurangoWorkspaceServer({
      path: symlinkWsDir,
      name: 'm4-worker-1',
      repo,
    });
    workspaces.stopAllDurangoWorkspaceServers();
    assert.equal(duplicateExited, false, 'symlink alias reused canonical serveRuns entry');
  }

  // --- Warm spare pool & fast handover lazy-deps integration -----------------
  {
    assert.equal(workspaces.cliSupportsWorkspaceWarm('0.16.0'), false);
    assert.equal(workspaces.cliSupportsWorkspaceWarm('0.17.0'), true);
    assert.equal(workspaces.cliSupportsWorkspaceWarm(null), true);

    const calls = [];
    const lazyWsDir = path.join(testRoot, 'ws-fast-lazy');
    await fs.mkdir(lazyWsDir, { recursive: true });
    const fastCreated = await workspaces.createDurangoWorkspace({
      projectPath: repo,
      name: 'fast-handover',
      from: 'HEAD',
      fast: true,
      targets: ['web'],
      replenishSpare: false,
      cliVersion: '0.17.0',
      cliRunner: async (args) => {
        calls.push(args);
        if (args[1] === 'new') {
          return {
            code: 0,
            stdout: '',
            stderr: '',
            json: {
              ok: true,
              depsPending: true,
              claimedFromSpare: false,
              workspace: {
                name: 'fast-handover',
                path: lazyWsDir,
                repo,
                portBase: 3500,
                portBlock: 10,
                createdAt: '2026-01-01T00:00:00.000Z',
                targets: ['web'],
              },
              clones: [],
              hints: [],
              configErrors: [],
            },
          };
        }
        return { code: 0, stdout: '', stderr: '', json: { ok: true, clones: [] } };
      },
    });
    assert.equal(fastCreated.ok, true);
    assert.equal(fastCreated.depsPending, true);
    assert.equal(fastCreated.claimedFromSpare, false);
    // Wait a tick for the fire-and-forget background `ws deps` call to run.
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(calls[0].includes('--lazy-deps'), 'fast workspace creation passes --lazy-deps');
    assert.ok(calls[0].includes('--from') && calls[0].includes('HEAD'), 'passes --from');
    assert.ok(
      calls.some((args) => args[0] === 'ws' && args[1] === 'deps' && args[2] === 'fast-handover'),
      'cold-pool depsPending triggers background ws deps'
    );

    // Older CLI without --lazy-deps retries cleanly without it.
    const legacyCalls = [];
    const legacyCreated = await workspaces.createDurangoWorkspace({
      projectPath: repo,
      name: 'legacy-handover',
      fast: true,
      replenishSpare: false,
      cliVersion: '0.17.0',
      cliRunner: async (args) => {
        legacyCalls.push(args);
        if (args.includes('--lazy-deps')) {
          return { code: 1, stdout: '', stderr: "Unknown option '--lazy-deps'", json: null };
        }
        return {
          code: 0,
          stdout: '',
          stderr: '',
          json: {
            ok: true,
            workspace: {
              name: 'legacy-handover',
              path: lazyWsDir,
              repo,
              portBase: 3510,
              portBlock: 10,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
            clones: [],
            hints: [],
            configErrors: [],
          },
        };
      },
    });
    assert.equal(legacyCreated.ok, true);
    assert.equal(legacyCalls.length, 2);
    assert.equal(legacyCalls[1].includes('--lazy-deps'), false);

    // warmDurangoWorkspaceSpare invokes `ws warm` and respects cliVersion gating.
    const unsupportedWarm = await workspaces.warmDurangoWorkspaceSpare({
      projectPath: repo,
      cliVersion: '0.15.0',
      cliRunner: async () => {
        throw new Error('must not invoke ws warm on <0.17.0');
      },
    });
    assert.equal(unsupportedWarm.unsupported, true);

    const warmArgs = [];
    const warmOk = await workspaces.warmDurangoWorkspaceSpare({
      projectPath: repo,
      cliVersion: '0.17.0',
      force: true,
      cliRunner: async (args) => {
        warmArgs.push(args);
        return { code: 0, stdout: '', stderr: '', json: { ok: true, spares: [{ name: 'warm-spare-1' }], created: 1, refreshed: 0 } };
      },
    });
    assert.equal(warmOk.ok, true);
    assert.equal(warmOk.created, 1);
    assert.equal(warmArgs[0][0], 'ws');
    assert.equal(warmArgs[0][1], 'warm');
  }

  // Cleanup M4 test workspaces
  assert.equal((await workspaces.removeDurangoWorkspace({ name: 'm4-worker-1', repo, force: true })).ok, true);
  assert.equal((await workspaces.removeDurangoWorkspace({ name: 'm4-worker-2', repo, force: true })).ok, true);

  console.log('Durango workspace and bundled CLI tests passed');
} finally {
  await fs.rm(testRoot, { recursive: true, force: true });
  app.quit();
}
