import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  applyGitHandoverState,
  captureGitHandoverState,
  checkGitHandoverTarget,
  decodeHandoverBundle,
  encodeHandoverBundle,
  needsDurangoHandoverWorkspace,
  resolveHandoverWorkspaceNameHint,
  sanitizeHandoverRelativePath,
  sanitizeHandoverWorkspaceName,
} from '../src/main/thread-handover-git.js';
import {
  buildHandoverContinuePrompt,
  buildHandoverResumeContext,
  buildHandoverSystemNote,
  nextPendingHandoverState,
  normalizeHandoverMessages,
  resolvePendingHandoverTarget,
} from '../src/app/threadHandover.ts';

const execFileAsync = promisify(execFile);
const git = (cwd: string, args: string[]) => execFileAsync('git', ['-C', cwd, ...args]);

const initRepo = async (dir: string) => {
  await fs.mkdir(dir, { recursive: true });
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await git(dir, ['config', 'user.name', 'Test User']);
};

const run = async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'durango-handover-test-'));
  try {
    // 1. Path sanitization & workspace slug helpers
    assert.equal(sanitizeHandoverRelativePath('src/index.ts'), 'src/index.ts');
    assert.equal(sanitizeHandoverRelativePath('./nested/a.txt'), 'nested/a.txt');
    assert.equal(sanitizeHandoverRelativePath('../escape.txt'), null);
    assert.equal(sanitizeHandoverRelativePath('/etc/passwd'), null);
    assert.equal(sanitizeHandoverRelativePath('.git/config'), null);
    assert.equal(sanitizeHandoverRelativePath('a/\0/b'), null);
    assert.equal(sanitizeHandoverWorkspaceName('feat/My Branch_123'), 'feat-my-branch-123');
    assert.equal(
      resolveHandoverWorkspaceNameHint({ durangoWorkspaceName: null, branch: 'main', title: 'Andromedus dev' }),
      'Andromedus dev'
    );
    assert.equal(
      resolveHandoverWorkspaceNameHint({ durangoWorkspaceName: 'my-ws', branch: 'main', title: 'Andromedus dev' }),
      'my-ws'
    );
    assert.equal(
      resolveHandoverWorkspaceNameHint({ durangoWorkspaceName: null, branch: 'feat/demo', title: 'Andromedus dev' }),
      'feat/demo'
    );
    assert.equal(
      needsDurangoHandoverWorkspace({ branch: 'main', dirty: false, unpushedCount: 0, untrackedFiles: [] }, 'main'),
      false
    );
    assert.equal(
      needsDurangoHandoverWorkspace({ branch: null, dirty: false, unpushedCount: 0, untrackedFiles: [] }, 'main'),
      false
    );
    assert.equal(
      needsDurangoHandoverWorkspace({ branch: 'main', dirty: true, unpushedCount: 0, untrackedFiles: [] }, 'main'),
      true
    );
    assert.equal(
      needsDurangoHandoverWorkspace({ branch: 'main', dirty: false, unpushedCount: 1, untrackedFiles: [] }, 'main'),
      true
    );
    assert.equal(
      needsDurangoHandoverWorkspace({ branch: 'feat/demo', dirty: false, unpushedCount: 0, untrackedFiles: [] }, 'main'),
      true
    );

    // 2. Full git handover round-trip: bare origin -> source clone & target clone
    const bareOrigin = path.join(tmpRoot, 'origin.git');
    await fs.mkdir(bareOrigin, { recursive: true });
    await git(bareOrigin, ['init', '--bare', '-b', 'main']);

    const sourceDir = path.join(tmpRoot, 'source');
    await initRepo(sourceDir);
    await fs.writeFile(path.join(sourceDir, 'README.md'), 'hello\n');
    await fs.writeFile(path.join(sourceDir, 'app.ts'), 'export const v = 1;\n');
    await git(sourceDir, ['add', '.']);
    await git(sourceDir, ['commit', '-m', 'initial commit']);
    await git(sourceDir, ['remote', 'add', 'origin', bareOrigin]);
    await git(sourceDir, ['push', '-u', 'origin', 'main']);

    const targetDir = path.join(tmpRoot, 'target');
    await execFileAsync('git', ['clone', bareOrigin, targetDir]);
    await git(targetDir, ['config', 'user.email', 'test@example.com']);
    await git(targetDir, ['config', 'user.name', 'Test User']);

    // On source: create feature branch, make an unpushed commit, staged edit, unstaged edit, untracked script
    await git(sourceDir, ['checkout', '-b', 'feat/handover-demo']);
    await fs.writeFile(path.join(sourceDir, 'committed.ts'), 'export const committed = true;\n');
    await git(sourceDir, ['add', 'committed.ts']);
    await git(sourceDir, ['commit', '-m', 'unpushed feature commit']);
    const sourceHead = (await git(sourceDir, ['rev-parse', 'HEAD'])).stdout.trim();

    await fs.writeFile(path.join(sourceDir, 'README.md'), 'hello staged\n');
    await git(sourceDir, ['add', 'README.md']);

    await fs.writeFile(path.join(sourceDir, 'app.ts'), 'export const v = 2;\n');

    const untrackedScript = path.join(sourceDir, 'scripts', 'run.sh');
    await fs.mkdir(path.dirname(untrackedScript), { recursive: true });
    await fs.writeFile(untrackedScript, '#!/bin/sh\necho hi\n');
    if (process.platform !== 'win32') await fs.chmod(untrackedScript, 0o755);

    const captured = await captureGitHandoverState(sourceDir);
    assert.ok(captured, 'git handover state should be captured');
    assert.equal(captured.branch, 'feat/handover-demo');
    assert.equal(captured.headSha, sourceHead);
    assert.equal(captured.unpushedCount, 1);
    assert.ok(captured.bundleBase64, 'unpushed commit bundle should be present');
    assert.ok(captured.stagedPatch?.includes('hello staged'), 'staged patch captured');
    assert.ok(captured.unstagedPatch?.includes('export const v = 2;'), 'unstaged patch captured');
    assert.equal(captured.untrackedFiles.length, 1);
    assert.equal(captured.untrackedFiles[0].path, 'scripts/run.sh');
    if (process.platform !== 'win32') assert.equal(captured.untrackedFiles[0].executable, true);

    // Encode/decode gzip bundle round-trip
    const encoded = await encodeHandoverBundle({
      version: 1,
      sourceMachineName: 'MacBook Pro',
      sourceThreadId: 'thread-1',
      thread: { title: 'Test', modelId: 'claude:sonnet', createdAt: new Date().toISOString(), messages: [] },
      git: captured,
    });
    const decoded = await decodeHandoverBundle(encoded);
    assert.equal(decoded.git.headSha, sourceHead);

    // Preflight on clean target succeeds
    const cleanPreflight = await checkGitHandoverTarget(targetDir, {
      hasGitChanges: true,
      branch: captured.branch,
    });
    assert.equal(cleanPreflight.ok, true);

    // Apply onto target clone
    const applied = await applyGitHandoverState(targetDir, decoded.git);
    assert.equal(applied.ok, true, applied.error);
    assert.equal(applied.branch, 'feat/handover-demo');

    // Verify exact HEAD, branch, staged index, unstaged worktree, and untracked file
    assert.equal((await git(targetDir, ['rev-parse', 'HEAD'])).stdout.trim(), sourceHead);
    assert.equal((await git(targetDir, ['branch', '--show-current'])).stdout.trim(), 'feat/handover-demo');
    assert.equal(await fs.readFile(path.join(targetDir, 'committed.ts'), 'utf8'), 'export const committed = true;\n');
    const targetStaged = (await git(targetDir, ['diff', '--cached'])).stdout;
    assert.ok(targetStaged.includes('hello staged'), 'staged diff should remain staged on target');
    const targetUnstaged = (await git(targetDir, ['diff'])).stdout;
    assert.ok(targetUnstaged.includes('export const v = 2;'), 'unstaged diff should remain unstaged on target');
    assert.equal(
      await fs.readFile(path.join(targetDir, 'scripts', 'run.sh'), 'utf8'),
      '#!/bin/sh\necho hi\n'
    );
    if (process.platform !== 'win32') {
      const stat = await fs.stat(path.join(targetDir, 'scripts', 'run.sh'));
      assert.ok((stat.mode & 0o111) !== 0, 'executable bit should be preserved');
    }

    // 3. Dirty target preflight refuses clobbering uncommitted work
    const dirtyPreflight = await checkGitHandoverTarget(targetDir, {
      hasGitChanges: true,
      branch: 'feat/handover-demo',
    });
    assert.equal(dirtyPreflight.ok, false);
    assert.equal(dirtyPreflight.dirty, true);

    // 4. Divergent local branch safety on clean target
    const divergentDir = path.join(tmpRoot, 'divergent');
    await execFileAsync('git', ['clone', bareOrigin, divergentDir]);
    await git(divergentDir, ['config', 'user.email', 'test@example.com']);
    await git(divergentDir, ['config', 'user.name', 'Test User']);
    await git(divergentDir, ['checkout', '-b', 'feat/handover-demo']);
    await fs.writeFile(path.join(divergentDir, 'other.ts'), 'export const other = 1;\n');
    await git(divergentDir, ['add', 'other.ts']);
    await git(divergentDir, ['commit', '-m', 'divergent local work']);
    const divergentSha = (await git(divergentDir, ['rev-parse', 'HEAD'])).stdout.trim();

    const appliedDivergent = await applyGitHandoverState(divergentDir, decoded.git);
    assert.equal(appliedDivergent.ok, true, appliedDivergent.error);
    assert.ok(
      appliedDivergent.branch?.startsWith('feat/handover-demo-handover-'),
      `expected safe handover branch name, got ${appliedDivergent.branch}`
    );
    // Original local divergent branch remains intact!
    assert.equal(
      (await git(divergentDir, ['rev-parse', 'refs/heads/feat/handover-demo'])).stdout.trim(),
      divergentSha
    );

    // 5. Durango workspace isolation on handover
    const durangoBase = path.join(tmpRoot, 'durango-base');
    const durangoWsDir = path.join(tmpRoot, 'durango-ws-isolated');
    await execFileAsync('git', ['clone', bareOrigin, durangoBase]);
    await execFileAsync('git', ['clone', bareOrigin, durangoWsDir]);
    // Dirty the base checkout to prove it is never touched when Durango workspace is used!
    await fs.writeFile(path.join(durangoBase, 'UNTOUCHED.txt'), 'keep me\n');

    const durangoPreflight = await checkGitHandoverTarget(durangoBase, {
      hasGitChanges: true,
      branch: 'feat/handover-demo',
      inspectDurangoProject: async () => ({ eligible: true }),
    });
    assert.equal(durangoPreflight.ok, true);
    assert.equal(durangoPreflight.isDurangoRepo, true);

    let createdWsName = '';
    const durangoApplied = await applyGitHandoverState(durangoBase, decoded.git, {
      inspectDurangoProject: async () => ({ eligible: true }),
      createDurangoWorkspace: async ({ name }) => {
        createdWsName = name;
        return {
          ok: true,
          workspace: { name, path: durangoWsDir, workingDir: durangoWsDir, repoRoot: durangoBase },
        };
      },
      workspaceNameHint: 'feat/handover-demo',
    });
    assert.equal(durangoApplied.ok, true);
    assert.equal(createdWsName, 'feat-handover-demo');
    assert.equal(durangoApplied.workingDir, durangoWsDir);
    assert.equal((await git(durangoWsDir, ['rev-parse', 'HEAD'])).stdout.trim(), sourceHead);
    assert.equal(await fs.readFile(path.join(durangoBase, 'UNTOUCHED.txt'), 'utf8'), 'keep me\n');

    // 5b. Clean main handover on a Durango repo skips cutting a throwaway workspace and leaves base untouched
    const cleanMainSource = path.join(tmpRoot, 'clean-main-source');
    await execFileAsync('git', ['clone', bareOrigin, cleanMainSource]);
    const cleanMainCaptured = await captureGitHandoverState(cleanMainSource);
    assert.ok(cleanMainCaptured);
    assert.equal(cleanMainCaptured.branch, 'main');
    assert.equal(cleanMainCaptured.dirty, false);
    assert.equal(cleanMainCaptured.unpushedCount, 0);

    // Advance durangoBase on main by a commit so we verify clean-main handover never runs git checkout against it
    await git(durangoBase, ['config', 'user.email', 'test@example.com']);
    await git(durangoBase, ['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(durangoBase, 'NEWER.txt'), 'newer main commit\n');
    await git(durangoBase, ['add', 'NEWER.txt']);
    await git(durangoBase, ['commit', '-m', 'newer base main commit']);
    const durangoBaseHead = (await git(durangoBase, ['rev-parse', 'HEAD'])).stdout.trim();
    assert.notEqual(durangoBaseHead, cleanMainCaptured.headSha);

    let cleanMainWsCreated = false;
    const cleanMainApplied = await applyGitHandoverState(durangoBase, cleanMainCaptured, {
      inspectDurangoProject: async () => ({ eligible: true }),
      createDurangoWorkspace: async () => {
        cleanMainWsCreated = true;
        throw new Error('should not create a workspace for a clean main handover');
      },
      workspaceNameHint: 'Andromedus dev',
    });
    assert.equal(cleanMainApplied.ok, true, cleanMainApplied.error);
    assert.equal(cleanMainWsCreated, false, 'clean main handover must not create a Durango workspace');
    assert.equal(cleanMainApplied.durangoWorkspace, null);
    assert.equal(cleanMainApplied.workingDir, durangoBase);
    assert.equal(cleanMainApplied.branch, 'main');
    assert.equal(
      (await git(durangoBase, ['rev-parse', 'HEAD'])).stdout.trim(),
      durangoBaseHead,
      'clean main handover must not mutate base checkout HEAD'
    );

    // 5c. Dirty main handover on a Durango repo cuts an isolated worktree and detaches cleanly when main is already checked out in base
    await fs.writeFile(path.join(cleanMainSource, 'app.ts'), 'export const v = 99;\n');
    const dirtyMainCaptured = await captureGitHandoverState(cleanMainSource);
    assert.ok(dirtyMainCaptured);
    assert.equal(dirtyMainCaptured.branch, 'main');
    assert.equal(dirtyMainCaptured.dirty, true);

    const durangoWorktreeDir = path.join(tmpRoot, 'durango-worktree-dirty-main');
    let dirtyMainWsName = '';
    const dirtyMainApplied = await applyGitHandoverState(durangoBase, dirtyMainCaptured, {
      inspectDurangoProject: async () => ({ eligible: true }),
      createDurangoWorkspace: async ({ name }) => {
        dirtyMainWsName = name;
        await git(durangoBase, ['worktree', 'add', '--detach', durangoWorktreeDir, 'HEAD']);
        return {
          ok: true,
          workspace: { name, path: durangoWorktreeDir, workingDir: durangoWorktreeDir, repoRoot: durangoBase },
        };
      },
      workspaceNameHint: resolveHandoverWorkspaceNameHint({
        durangoWorkspaceName: null,
        branch: dirtyMainCaptured.branch,
        title: 'Andromedus dev',
      }),
    });
    assert.equal(dirtyMainApplied.ok, true, dirtyMainApplied.error);
    assert.equal(dirtyMainWsName, 'andromedus-dev');
    assert.equal(dirtyMainApplied.workingDir, durangoWorktreeDir);
    assert.equal(dirtyMainApplied.warnings.length, 0, `unexpected warnings: ${dirtyMainApplied.warnings.join('; ')}`);
    assert.equal((await git(durangoWorktreeDir, ['rev-parse', 'HEAD'])).stdout.trim(), dirtyMainCaptured.headSha);
    assert.equal(await fs.readFile(path.join(durangoWorktreeDir, 'app.ts'), 'utf8'), 'export const v = 99;\n');
    assert.equal(await fs.readFile(path.join(durangoBase, 'app.ts'), 'utf8'), 'export const v = 1;\n');

    // 5d. Clean pushed feature branch handover on a Durango repo still isolates into a workspace
    const featureOriginSource = path.join(tmpRoot, 'feature-pushed-source');
    await execFileAsync('git', ['clone', bareOrigin, featureOriginSource]);
    await git(featureOriginSource, ['config', 'user.email', 'test@example.com']);
    await git(featureOriginSource, ['config', 'user.name', 'Test User']);
    await git(featureOriginSource, ['checkout', '-b', 'feat/clean-pushed']);
    await fs.writeFile(path.join(featureOriginSource, 'pushed.txt'), 'pushed\n');
    await git(featureOriginSource, ['add', 'pushed.txt']);
    await git(featureOriginSource, ['commit', '-m', 'pushed feature commit']);
    await git(featureOriginSource, ['push', '-u', 'origin', 'feat/clean-pushed']);
    const cleanFeatureCaptured = await captureGitHandoverState(featureOriginSource);
    assert.ok(cleanFeatureCaptured);
    assert.equal(cleanFeatureCaptured.dirty, false);
    assert.equal(cleanFeatureCaptured.unpushedCount, 0);
    assert.equal(cleanFeatureCaptured.branch, 'feat/clean-pushed');

    const durangoFeatureWs = path.join(tmpRoot, 'durango-ws-clean-feature');
    await execFileAsync('git', ['clone', bareOrigin, durangoFeatureWs]);
    let cleanFeatureWsName = '';
    const cleanFeatureApplied = await applyGitHandoverState(durangoBase, cleanFeatureCaptured, {
      inspectDurangoProject: async () => ({ eligible: true }),
      createDurangoWorkspace: async ({ name }) => {
        cleanFeatureWsName = name;
        return {
          ok: true,
          workspace: { name, path: durangoFeatureWs, workingDir: durangoFeatureWs, repoRoot: durangoBase },
        };
      },
      workspaceNameHint: resolveHandoverWorkspaceNameHint({
        durangoWorkspaceName: null,
        branch: cleanFeatureCaptured.branch,
        title: 'Clean feature',
      }),
    });
    assert.equal(cleanFeatureApplied.ok, true, cleanFeatureApplied.error);
    assert.equal(cleanFeatureWsName, 'feat-clean-pushed');
    assert.equal(cleanFeatureApplied.branch, 'feat/clean-pushed');
    assert.equal((await git(durangoFeatureWs, ['branch', '--show-current'])).stdout.trim(), 'feat/clean-pushed');
    assert.equal((await git(durangoBase, ['branch', '--show-current'])).stdout.trim(), 'main');

    // 6. Pure threadHandover helpers
    const rawMessages = [
      { id: 'm1', role: 'user' as const, content: 'Implement feature X', ts: '2026-01-01T00:00:00.000Z' },
      {
        id: 'm2',
        role: 'agent' as const,
        kind: 'agent-run' as const,
        content: 'Editing files now…',
        status: 'running' as const,
        ts: '2026-01-01T00:00:01.000Z',
        activities: [
          { id: 'a1', type: 'tool' as const, title: 'Edit src/app.ts', detail: '+10/-2', status: 'done' as const, ts: '2026-01-01T00:00:02.000Z' },
        ],
      },
    ];
    const normalized = normalizeHandoverMessages(rawMessages, 'omarchy', '2026-01-01T00:01:00.000Z');
    assert.equal(normalized[1].status, 'stopped');
    assert.equal(normalized[1].statusText, 'Handed over to omarchy.');
    assert.equal(normalized[1].completedAt, '2026-01-01T00:01:00.000Z');

    const runningCtx = buildHandoverResumeContext(normalized, {
      sourceMachineName: 'MacBook Pro',
      targetMachineName: 'omarchy',
      wasRunning: true,
      gitSummary: { branch: 'feat/handover-demo', unpushedCount: 1, dirty: true, changedFileCount: 3 },
    });
    assert.ok(runningCtx.includes('[Orion thread handover]'));
    assert.ok(runningCtx.includes('actively running on MacBook Pro'));
    assert.ok(runningCtx.includes('Edit src/app.ts'));
    assert.ok(runningCtx.includes('Branch: feat/handover-demo'));
    assert.ok(runningCtx.includes('Carried over 1 unpushed commit(s).'));

    const idleCtx = buildHandoverResumeContext(normalized, {
      sourceMachineName: 'MacBook Pro',
      targetMachineName: 'omarchy',
      wasRunning: false,
      gitSummary: { branch: 'feat/handover-demo', dirty: false },
    });
    assert.ok(idleCtx.includes('moved from MacBook Pro to omarchy'));
    assert.ok(!idleCtx.includes('Recent tool/activity log:'));

    const note = buildHandoverSystemNote({
      sourceMachineName: 'MacBook Pro',
      targetMachineName: 'omarchy',
      wasRunning: true,
      gitSummary: { branch: 'feat/handover-demo', dirty: true, changedFileCount: 2 },
    });
    assert.equal(note, 'Handed over from MacBook Pro to omarchy · branch feat/handover-demo · 2 uncommitted changes.');

    const continuePrompt = buildHandoverContinuePrompt('MacBook Pro');
    assert.ok(continuePrompt.includes('MacBook Pro'));

    // 7. Deferred idle handover staging helpers
    // Local -> Remote stages remote target
    const stagedRemote = nextPendingHandoverState(null, { id: 'm-omarchy', name: 'omarchy' }, 'MacBook Pro');
    assert.deepEqual(stagedRemote, { machineId: 'm-omarchy', machineName: 'omarchy' });
    // Switching back to Local clears staged target
    assert.equal(nextPendingHandoverState(null, null, 'MacBook Pro'), null);
    // Remote -> Local stages null machineId with local machine name
    const stagedLocal = nextPendingHandoverState('m-omarchy', null, 'MacBook Pro');
    assert.deepEqual(stagedLocal, { machineId: null, machineName: 'MacBook Pro' });
    // Remote A -> Remote B stages Remote B; switching back to Remote A clears
    assert.deepEqual(
      nextPendingHandoverState('m-omarchy', { id: 'm-studio', name: 'Mac Studio' }, 'MacBook Pro'),
      { machineId: 'm-studio', machineName: 'Mac Studio' }
    );
    assert.equal(
      nextPendingHandoverState('m-omarchy', { id: 'm-omarchy', name: 'omarchy' }, 'MacBook Pro'),
      null
    );

    // Resolution only applies to idle started threads targeting a different machine
    assert.deepEqual(
      resolvePendingHandoverTarget(null, stagedRemote, { isStarted: true, isRunning: false }),
      stagedRemote
    );
    assert.equal(
      resolvePendingHandoverTarget(null, stagedRemote, { isStarted: false, isRunning: false }),
      null
    );
    assert.equal(
      resolvePendingHandoverTarget(null, stagedRemote, { isStarted: true, isRunning: true }),
      null
    );
    assert.equal(
      resolvePendingHandoverTarget('m-omarchy', stagedRemote, { isStarted: true, isRunning: false }),
      null
    );
    assert.deepEqual(
      resolvePendingHandoverTarget('m-omarchy', stagedLocal, { isStarted: true, isRunning: false }),
      stagedLocal
    );

    console.log('test-thread-handover: all assertions passed');
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
};

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
