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

const { app } = await import('electron');
app.setPath('userData', path.join(testRoot, 'userData'));
const cli = await import('../src/main/bundled-cli.js');
const workspaces = await import('../src/main/durango-workspaces.js');

const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;
const run = (file, args, options = {}) =>
  execFileSync(file, args, { encoding: 'utf8', env: childEnv, ...options }).trim();
const git = (cwd, ...args) =>
  run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args]);

try {
  // --- Launchers ---------------------------------------------------------------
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

  console.log('Durango workspace and bundled CLI tests passed');
} finally {
  await fs.rm(testRoot, { recursive: true, force: true });
  app.quit();
}
