import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  applyGitHandoverState,
  applyHandoverGitBundle,
  captureGitHandoverState,
  captureHandoverGitBundle,
  checkGitHandoverTarget,
  decodeHandoverBundle,
  encodeHandoverBundle,
  extractWorkspaceNamesFromMessages,
  needsDurangoHandoverWorkspace,
  resolveHandoverWorkspaceNameHint,
  sanitizeHandoverRelativePath,
  sanitizeHandoverWorkspaceName,
} from '../src/main/thread-handover-git.js';
import { formatAnsweredQuestions } from '../src/main/question-format.js';
import {
  buildHandoverContinuePrompt,
  buildHandoverResumeContext,
  buildHandoverSystemNote,
  hasThreadHandoverState,
  handoverSummary,
  extractAnsweredQuestions,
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

    // 8. Adopted / agent-created Durango workspace discovery, target scoping, and snapshot transfer
    const extractedWsNames = extractWorkspaceNamesFromMessages([
      {
        id: 'm-ws-1',
        role: 'agent',
        content: '',
        ts: '2026-01-01T00:00:00.000Z',
        activities: [
          {
            id: 'a-ws-1',
            type: 'command',
            title: 'Command - durango-code ws new temp-ws',
            input: JSON.stringify({ CommandLine: 'durango-code ws new temp-ws && ds ws rm temp-ws' }),
            status: 'done',
            ts: '2026-01-01T00:00:01.000Z',
          },
          {
            id: 'a-ws-2',
            type: 'command',
            title: 'Command - durango-code ws new feat-iap',
            input: JSON.stringify({
              CommandLine:
                'durango-code ws new feat-iap --target api --target web --target mobile && durango-code ws path feat-iap',
            }),
            status: 'done',
            ts: '2026-01-01T00:00:02.000Z',
          },
        ],
      },
    ]);
    assert.deepEqual(extractedWsNames, ['feat-iap']);

    // Simulate a thread started in the clean Durango base checkout where the agent
    // ran `ws new feat-iap` (adopted workspace) and made unfinished edits there.
    const adoptedBase = path.join(tmpRoot, 'adopted-base');
    const adoptedWs = path.join(tmpRoot, 'adopted-ws-feat-iap');
    await execFileAsync('git', ['clone', bareOrigin, adoptedBase]);
    await git(adoptedBase, ['worktree', 'add', '--detach', adoptedWs, 'HEAD']);
    await fs.writeFile(path.join(adoptedWs, 'app.ts'), 'export const v = 42;\n');
    await fs.writeFile(path.join(adoptedWs, 'iap.swift'), 'import StoreKit\n');

    const capturedAdopted = await captureHandoverGitBundle({
      threadId: 'thread-iap',
      projectPath: adoptedBase,
      workingDir: adoptedBase, // base checkout is clean, simulating threadWorkingDir ignoring adopted ws
      durangoWorkspace: null, // even before renderer synced durangoWorkspace into store
      messages: [
        {
          id: 'm-iap',
          role: 'agent',
          content: 'Created workspace',
          ts: '2026-01-01T00:00:00.000Z',
          activities: [
            {
              id: 'a-iap',
              type: 'command',
              title: 'Command - durango-code ws new feat-iap',
              input: JSON.stringify({
                CommandLine: 'durango-code ws new feat-iap --target api --target mobile',
              }),
              status: 'done',
              ts: '2026-01-01T00:00:01.000Z',
            },
          ],
        },
      ],
      inspectDurangoProject: async () => ({ eligible: true, baseRoot: adoptedBase }),
      listThreadWorkspaces: () => ({ ok: true, workspaces: [] }),
      findWorkspace: async ({ name }) =>
        name === 'feat-iap'
          ? {
              ok: true,
              workspace: {
                name: 'feat-iap',
                path: adoptedWs,
                workingDir: adoptedWs,
                repo: adoptedBase,
                portBase: 3100,
                portBlock: 10,
                createdAt: '2026-01-01T00:00:01.000Z',
                targets: ['api', 'web', 'mobile'],
              },
            }
          : { ok: true, workspace: null },
    });
    assert.ok(capturedAdopted.git, 'adopted workspace git state should be captured');
    assert.equal(capturedAdopted.git.fromDurangoWorkspace, true);
    assert.equal(capturedAdopted.git.sourceWorkspaceName, 'feat-iap');
    assert.deepEqual(capturedAdopted.git.sourceWorkspaceTargets, ['api', 'web', 'mobile']);
    assert.equal(capturedAdopted.git.dirty, true);
    assert.ok(capturedAdopted.git.changedFiles.includes('app.ts'));
    assert.ok(capturedAdopted.git.changedFiles.includes('iap.swift'));

    const targetAdoptedBase = path.join(tmpRoot, 'target-adopted-base');
    const targetAdoptedWs = path.join(tmpRoot, 'target-adopted-ws');
    await execFileAsync('git', ['clone', bareOrigin, targetAdoptedBase]);
    let receivedTargetName = '';
    let receivedTargets: string[] | undefined;
    let receivedFast: boolean | undefined;
    let receivedFrom: string | undefined;
    const appliedAdopted = await applyHandoverGitBundle(
      targetAdoptedBase,
      {
        version: 1,
        thread: { title: 'In-App Purchases', durangoWorkspaceName: 'feat-iap' },
        git: capturedAdopted.git,
        extraWorkspaces: capturedAdopted.extraWorkspaces,
      },
      {
        inspectDurangoProject: async () => ({ eligible: true, baseRoot: targetAdoptedBase }),
        createDurangoWorkspace: async ({ name, targets, fast, from }) => {
          receivedTargetName = name;
          receivedTargets = targets;
          receivedFast = fast;
          receivedFrom = from;
          await git(targetAdoptedBase, ['worktree', 'add', '--detach', targetAdoptedWs, 'HEAD']);
          return {
            ok: true,
            claimedFromSpare: true,
            depsPending: false,
            workspace: {
              name,
              path: targetAdoptedWs,
              workingDir: targetAdoptedWs,
              repo: targetAdoptedBase,
              portBase: 3200,
              portBlock: 10,
              createdAt: '2026-01-01T00:01:00.000Z',
              targets,
            },
          };
        },
      }
    );
    assert.equal(appliedAdopted.ok, true, appliedAdopted.error);
    assert.equal(receivedTargetName, 'feat-iap');
    assert.deepEqual(receivedTargets, ['api', 'web', 'mobile']);
    assert.equal(receivedFast, true, 'handover should request fast warm-spare / lazy-deps workspace creation');
    assert.equal(receivedFrom, capturedAdopted.git.headSha, 'handover should pass local headSha via --from to skip remote sync');
    assert.equal(await fs.readFile(path.join(targetAdoptedWs, 'app.ts'), 'utf8'), 'export const v = 42;\n');
    assert.equal(await fs.readFile(path.join(targetAdoptedWs, 'iap.swift'), 'utf8'), 'import StoreKit\n');
    assert.equal(appliedAdopted.gitSummary?.workspaceName, 'feat-iap');
    assert.equal(appliedAdopted.gitSummary?.workspacePath, targetAdoptedWs);
    assert.equal(appliedAdopted.gitSummary?.sourceWorkspacePath, adoptedWs);
    assert.equal(appliedAdopted.gitSummary?.depsPending, undefined);

    // Source branch pins require a newer receiver. Keep the original base
    // separate from the working HEAD, including unpushed commits.
    const baseOid = capturedAdopted.git.headSha;
    await git(adoptedWs, ['add', 'app.ts']);
    await git(adoptedWs, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'local edit']);
    const targetBranch = 'release/v1';
    const repoId = 'repo-test';
    const branchCapture = await captureHandoverGitBundle({
      projectPath: adoptedBase,
      durangoWorkspace: { ...capturedAdopted.primaryWorkspace, targetBranch },
      inspectDurangoProject: async () => ({ eligible: true, baseRoot: adoptedBase }),
      workspaceHandoverDestination: async () => ({ repoId, targetBranch, baseOid }),
    });
    const branchBundle = await decodeHandoverBundle(await encodeHandoverBundle({
      version: 1, thread: { title: 'Release' }, git: branchCapture.git,
    }));
    assert.equal(decoded.version, 1);
    assert.equal(branchBundle.version, 2);
    assert.notEqual(baseOid, branchBundle.git.headSha);
    assert.equal(branchBundle.git.sourceWorkspaceBaseOid, baseOid);
    assert.deepEqual(branchBundle.git.sourceTarget, { branch: targetBranch, repoId });
    assert.equal((await applyHandoverGitBundle(targetDir, branchBundle)).ok, false, 'refuse a regular checkout');
    assert.equal((await applyHandoverGitBundle(targetDir, {
      ...branchBundle, git: { ...branchBundle.git, sourceTarget: undefined },
    })).ok, false, 'refuse missing target metadata');
    const inspectBranchProject = async () => ({ eligible: true, baseRoot: targetAdoptedBase });
    const unsupported = await applyHandoverGitBundle(targetAdoptedBase, branchBundle, {
      inspectDurangoProject: inspectBranchProject,
      createDurangoWorkspace: async () => ({ ok: true, workspace: { name: 'legacy', path: targetAdoptedBase } }),
    });
    assert.equal(unsupported.ok, false, 'an older CLI ignored the target');
    const branchWs = path.join(tmpRoot, 'branch-ws');
    const appliedBranch = await applyHandoverGitBundle(targetAdoptedBase, branchBundle, {
      inspectDurangoProject: inspectBranchProject,
      createDurangoWorkspace: async (input) => {
        assert.equal(input.targetBranch, targetBranch);
        assert.equal(input.expectedRepoId, repoId);
        assert.equal(input.targetBaseOid, baseOid);
        assert.equal(input.from, undefined);
        assert.deepEqual(input.targets, ['api', 'web', 'mobile']);
        await git(targetAdoptedBase, ['worktree', 'add', '--detach', branchWs, baseOid]);
        return { ok: true, workspace: { name: input.name, path: branchWs, baseOid, targetBranch } };
      },
    });
    assert.equal(appliedBranch.ok, true, appliedBranch.error);
    assert.equal(appliedBranch.gitSummary?.targetBranch, targetBranch);
    assert.equal((await git(branchWs, ['rev-parse', 'HEAD'])).stdout.trim(), branchBundle.git.headSha);
    assert.equal(await fs.readFile(path.join(branchWs, 'iap.swift'), 'utf8'), 'import StoreKit\n');

    assert.deepEqual(appliedBranch.sourceTarget, { projectPath: targetAdoptedBase, branch: targetBranch, repoId });

    // A pre-turn selection also requires a v2 receiver. It carries neither
    // the sender's absolute project path nor edits from the shared checkout.
    const pendingTarget = { branch: targetBranch, repoId, isDefault: false };
    const hostThread = {
      threadId: 'thread-iap', projectPath: adoptedBase,
      sourceTarget: { ...pendingTarget, projectPath: adoptedBase },
      inspectDurangoProject: async () => ({ eligible: true, baseRoot: adoptedBase }),
      workspaceHandoverDestination: async () => ({ repoId, targetBranch, baseOid }),
      messages: [{ activities: [{ input: 'durango-code ws new feat-iap' }] }],
    };
    const registered = { ...capturedAdopted.primaryWorkspace, targetBranch, adopted: true };
    for (const byName of [false, true]) {
      const recovered = await captureHandoverGitBundle({
        ...hostThread,
        listThreadWorkspaces: () => ({ ok: true, workspaces: byName ? [] : [registered] }),
        findWorkspace: async ({ name }) => ({ ok: true, workspace: byName && name === registered.name ? registered : null }),
      });
      assert.equal(recovered.primaryWorkspace.path, adoptedWs);
      assert.equal(recovered.git.sourceWorkspaceBaseOid, baseOid);
      assert.equal(recovered.git.headSha, branchBundle.git.headSha);
      assert.deepEqual(recovered.git.sourceTarget, branchBundle.git.sourceTarget);
    }
    await assert.rejects(captureHandoverGitBundle({
      ...hostThread, listThreadWorkspaces: () => ({ ok: false }),
    }), /Could not check/);
    await assert.rejects(captureHandoverGitBundle({
      ...hostThread, listThreadWorkspaces: () => ({ ok: true, workspaces: [registered] }),
      sourceTarget: { ...hostThread.sourceTarget, branch: 'other' },
    }), /no longer matches/);
    const pendingCapture = await captureHandoverGitBundle({
      ...hostThread,
      listThreadWorkspaces: () => ({ ok: true, workspaces: [] }),
      findWorkspace: async () => ({ ok: true, workspace: null }),
    });
    assert.deepEqual(pendingCapture.git, { pendingSourceTarget: pendingTarget });
    const pendingArchive = await decodeHandoverBundle(await encodeHandoverBundle({
      version: 1, thread: { title: 'Pending' }, git: pendingCapture.git,
    }));
    assert.equal(pendingArchive.version, 2);
    assert.equal((await applyHandoverGitBundle(targetAdoptedBase, pendingArchive)).ok, false);
    const imported = await applyHandoverGitBundle(targetAdoptedBase, pendingArchive, {
      verifyPendingSourceTarget: async (dir, pending) => {
        assert.equal(dir, targetAdoptedBase);
        assert.deepEqual(pending, pendingTarget);
      },
    });
    assert.equal(imported.ok, true);
    assert.deepEqual(imported.sourceTarget, { projectPath: targetAdoptedBase, ...pendingTarget });
    assert.equal(imported.durangoWorkspace, null);
    // Names that resemble serialized values must stay literal in both
    // the pending-target archive and an active workspace's CLI arguments.
    for (const [index, branch] of ['1.0', '"main"', '12345678901234567890'].entries()) {
      const pending = await captureHandoverGitBundle({
        ...hostThread, sourceTarget: { ...hostThread.sourceTarget, branch },
      });
      const pendingBundle = await decodeHandoverBundle(await encodeHandoverBundle({
        version: 1, thread: {}, git: pending.git,
      }));
      const selection = await applyHandoverGitBundle(targetAdoptedBase, pendingBundle, {
        verifyPendingSourceTarget: async (_dir, target) => assert.equal(target.branch, branch),
      });
      assert.equal(selection.ok, true, selection.error);
      assert.equal(selection.sourceTarget.branch, branch);

      const captured = await captureHandoverGitBundle({
        ...hostThread, sourceTarget: { ...hostThread.sourceTarget, branch },
        durangoWorkspace: { ...registered, targetBranch: branch },
        workspaceHandoverDestination: async () => ({ repoId, targetBranch: branch, baseOid }),
      });
      const archive = await decodeHandoverBundle(await encodeHandoverBundle({
        version: 1, thread: {}, git: captured.git,
      }));
      const restored = await applyHandoverGitBundle(targetAdoptedBase, archive, {
        inspectDurangoProject: inspectBranchProject,
        createDurangoWorkspace: async (input) => {
          assert.equal(input.targetBranch, branch);
          assert.equal(input.targetBaseOid, baseOid);
          const dir = path.join(tmpRoot, `literal-${index}`);
          await git(targetAdoptedBase, ['worktree', 'add', '--detach', dir, baseOid]);
          return { ok: true, workspace: { name: input.name, path: dir, baseOid, targetBranch: input.targetBranch } };
        },
      });
      assert.equal(restored.ok, true, restored.error);
      assert.equal(restored.sourceTarget.branch, branch);
      assert.equal(restored.durangoWorkspace.targetBranch, branch);
      assert.equal(restored.gitSummary.targetBranch, branch);
    }

    const stale = await applyHandoverGitBundle(targetAdoptedBase, pendingArchive, {
      verifyPendingSourceTarget: async () => { throw new Error('Changed project'); },
    });
    assert.equal(stale.ok, false);
    await assert.rejects(encodeHandoverBundle({ git: { ...pendingCapture.git, dirty: true } }), /pending branch/);

    // Explicit clean Durango workspace (fromDurangoWorkspace: true) still cuts a workspace on target
    assert.equal(
      needsDurangoHandoverWorkspace(
        { branch: null, dirty: false, unpushedCount: 0, untrackedFiles: [], fromDurangoWorkspace: true },
        'main'
      ),
      true
    );

    // Six changed workspaces must never silently become a successful five.
    const workspaces = await Promise.all(Array.from({ length: 6 }, async (_, index) => {
      const dir = path.join(tmpRoot, `edited-${index}`);
      await initRepo(dir);
      await fs.writeFile(path.join(dir, 'work.txt'), String(index));
      return { name: `edited-${index}`, path: dir };
    }));
    const overflow = await captureHandoverGitBundle({
      projectPath: adoptedBase, durangoWorkspaces: workspaces,
      inspectDurangoProject: async () => ({ eligible: true, baseRoot: adoptedBase }),
    });
    assert.equal(overflow.extraWorkspaces.length, 4);
    assert.match(overflow.git.warnings[0], /5 of 6 workspaces.*edited-0/);
    await assert.rejects(encodeHandoverBundle(overflow), /Handover stopped.*5 of 6/);
    const blocked = await applyHandoverGitBundle(targetDir, overflow);
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /edited-0/);
    const big = path.join(workspaces[0].path, 'large.dat');
    await fs.writeFile(big, '');
    await fs.truncate(big, 6 * 1024 * 1024);
    const tooLarge = await captureGitHandoverState(workspaces[0].path);
    assert.match(tooLarge.warnings.join(' '), /large.dat.*5 MiB/);
    await assert.rejects(encodeHandoverBundle({ git: captured, extraWorkspaces: [{ git: tooLarge }] }), /large.dat/);
    const brokenTarget = path.join(tmpRoot, 'missing-project');
    await fs.mkdir(brokenTarget);
    const incomplete = await applyHandoverGitBundle(brokenTarget, { git: captured });
    assert.equal(incomplete.ok, false);
    assert.match(incomplete.error, /source thread was kept/);
    assert.equal(handoverSummary({
      workspaceName: 'api', changedFileCount: 3,
      extraWorkspaces: [{ name: 'ui', path: '/ui', changedFileCount: 2 }],
    }), '2 workspaces (api, ui) · 5 changed files');

    // 9. Answered questions formatting, secret redaction, and preservation in handover context
    const formattedQA = formatAnsweredQuestions(
      [
        { id: 'q1', question: 'How should iOS IAP pricing handle Apple commission?' },
        { id: 'q2', question: 'What about the US storefront link?' },
        { id: 'q3', question: 'API secret token?', isSecret: true },
      ],
      {
        q1: ['Markup iOS prices ~20-30% (Pro $6.99/mo)'],
        q2: ['Keep IAP everywhere AND keep US-only durango.sh link'],
        q3: ['super-secret-value'],
      }
    );
    assert.ok(formattedQA.includes('Q: How should iOS IAP pricing handle Apple commission?'));
    assert.ok(formattedQA.includes('A: Markup iOS prices ~20-30% (Pro $6.99/mo)'));
    assert.ok(formattedQA.includes('A: [redacted]'));
    assert.ok(!formattedQA.includes('super-secret-value'));

    // Build a message with 25 activities where the answered Question is activity #0 (well outside the last 16)
    const manyFillerActivities = Array.from({ length: 24 }, (_, idx) => ({
      id: `fill-${idx}`,
      type: 'tool' as const,
      title: `Read file-${idx}.ts`,
      status: 'done' as const,
      ts: '2026-01-01T00:00:05.000Z',
    }));
    const qaMessages = [
      { id: 'u1', role: 'user' as const, content: 'Add iOS IAP', ts: '2026-01-01T00:00:00.000Z' },
      {
        id: 'a1',
        role: 'agent' as const,
        kind: 'agent-run' as const,
        content: 'Started implementation.',
        status: 'stopped' as const,
        ts: '2026-01-01T00:00:01.000Z',
        activities: [
          {
            id: 'q-act-1',
            type: 'tool' as const,
            toolName: 'ask_question',
            title: 'Question',
            status: 'done' as const,
            output: formattedQA,
            ts: '2026-01-01T00:00:02.000Z',
          },
          {
            id: 'q-act-cancelled',
            type: 'tool' as const,
            toolName: 'AskUserQuestion',
            title: 'Tool - AskUserQuestion',
            status: 'done' as const,
            output: 'The user input request was cancelled.',
            ts: '2026-01-01T00:00:03.000Z',
          },
          ...manyFillerActivities,
          {
            id: 'plan-1',
            type: 'plan' as const,
            title: 'Tasks (1/3)',
            status: 'running' as const,
            plan: [
              { content: 'Create Swift StoreKit 2 module', status: 'done' as const },
              { content: 'Add Convex Apple IAP mutations', status: 'in_progress' as const },
              { content: 'Wire mobile purchase UI', status: 'pending' as const },
            ],
            ts: '2026-01-01T00:00:10.000Z',
          },
        ],
      },
    ];
    assert.equal(extractAnsweredQuestions(qaMessages[1]).length, 1);

    const qaRunningCtx = buildHandoverResumeContext(qaMessages, {
      sourceMachineName: 'MacBook Air',
      targetMachineName: 'workstation',
      wasRunning: true,
      gitSummary: {
        workspaceName: 'feat-iap',
        workspacePath: '/home/dev/.durango/ws/app/feat-iap',
        sourceWorkspacePath: '/Users/dev/.durango/ws/app/feat-iap',
        dirty: true,
        changedFileCount: 2,
        changedFiles: ['server/appleIap.ts', 'mobile/modules/iap/ios/IAPModule.swift'],
      },
    });
    assert.ok(qaRunningCtx.includes('User decisions / answered questions from earlier in this thread'));
    assert.ok(qaRunningCtx.includes('Markup iOS prices ~20-30% (Pro $6.99/mo)'));
    assert.ok(qaRunningCtx.includes('Keep IAP everywhere AND keep US-only durango.sh link'));
    assert.ok(!qaRunningCtx.includes('The user input request was cancelled.'));
    assert.ok(qaRunningCtx.includes('Workspace: feat-iap (/home/dev/.durango/ws/app/feat-iap)'));
    assert.ok(qaRunningCtx.includes('Transferred from source workspace: /Users/dev/.durango/ws/app/feat-iap'));
    assert.ok(qaRunningCtx.includes('server/appleIap.ts'));
    assert.ok(qaRunningCtx.includes('[in_progress] Add Convex Apple IAP mutations'));

    // Idle handover MUST ALSO preserve answered questions!
    const qaIdleCtx = buildHandoverResumeContext(qaMessages, {
      sourceMachineName: 'MacBook Air',
      targetMachineName: 'workstation',
      wasRunning: false,
      gitSummary: { workspaceName: 'feat-iap', dirty: true, changedFileCount: 2 },
    });
    assert.ok(qaIdleCtx.includes('Markup iOS prices ~20-30% (Pro $6.99/mo)'));
    assert.ok(!qaIdleCtx.includes('Recent tool/activity log:'));

    const wsNote = buildHandoverSystemNote({
      sourceMachineName: 'MacBook Air',
      targetMachineName: 'workstation',
      wasRunning: true,
      gitSummary: { workspaceName: 'feat-iap', dirty: true, changedFileCount: 15 },
    });
    assert.equal(
      wsNote,
      'Handed over from MacBook Air to workstation · workspace feat-iap · 15 uncommitted changes.'
    );

    const lazyDepsCtx = buildHandoverResumeContext(qaMessages, {
      sourceMachineName: 'MacBook Air',
      targetMachineName: 'workstation',
      wasRunning: true,
      gitSummary: { workspaceName: 'feat-iap', dirty: true, changedFileCount: 2, depsPending: true },
    });
    assert.ok(lazyDepsCtx.includes('Dependencies are being cloned into this workspace in the background'));

    // An empty transcript with a selected branch must take the handover
    // path. Exercise the actual Zustand store and workspace startup controller.
    const { useOrionStore } = await import('../src/store');
    const { createEnsureThreadDurangoWorkspace } = await import('../src/app/turnController');
    const { canChooseSourceTarget, canClearSourceTarget, handoverSourceTargetPatch } = await import('../src/app/durangoWorkspace');
    const project = { id: 'p', path: targetAdoptedBase, name: 'target' };
    useOrionStore.setState({ projects: [project] });
    const store = useOrionStore.getState;
    const id = store().createThread(project.id);
    const current = () => store().threads.find((thread) => thread.id === id)!;
    assert.equal(hasThreadHandoverState(current()), false);
    const update = (patch) => store().updateThread(id, patch);
    update(handoverSourceTargetPatch(imported.sourceTarget, null, current()));
    assert.equal(current().durangoWorkspaceRemovedAt, undefined);
    assert.equal(hasThreadHandoverState(current()), true);
    assert.equal(canChooseSourceTarget(current()), true);
    assert.equal(canChooseSourceTarget({ ...current(), agentSessionIds: { codex: 'session' } }), false);
    assert.equal(canChooseSourceTarget({ ...current(), summary: { ...current().summary, lastAgentRun: {} } }), false);
    let setup = false;
    let creates = 0;
    let removals = 0;
    let mode = 'inspect';
    const workspace = { name: 'pending', path: branchWs, workingDir: branchWs, repo: targetAdoptedBase,
      createdAt: '2026-01-01T00:01:00.000Z', targetBranch, baseOid, portBase: 3000, portBlock: 10 };
    const bridge = {
      saveThreads: async () => true,
      saveStore: async () => true,
      inspectDurangoWorkspaceProject: async () => {
        assert.equal(setup, true);
        if (mode === 'inspect') update({ projectId: 'other' });
        return { eligible: true };
      },
      createDurangoWorkspace: async (input) => {
        creates++;
        assert.equal(input.targetBranch, targetBranch);
        assert.equal(input.expectedRepoId, repoId);
        if (mode === 'create') update({ projectId: 'other' });
        return { ok: true, workspace };
      },
      removeDurangoWorkspace: async (input) => {
        assert.equal(input.expectedPath, workspace.path);
        assert.equal(input.expectedCreatedAt, workspace.createdAt);
        assert.ok(!input.force);
        removals++;
        return { ok: true };
      },
    };
    Object.assign(globalThis, { window: { orion: bridge } });
    const ensure = createEnsureThreadDurangoWorkspace({
      markWorkspaceThreads: (_kind, _ids, pending) => { setup = pending; },
      updateThread: store().updateThread,
    });
    assert.equal((await ensure(id, 'swap')).ok, false);
    assert.equal(setup, false);
    assert.equal(creates, 0);
    assert.equal(current().sourceTarget, undefined);
    mode = 'create';
    update({ projectId: project.id });
    update({ sourceTarget: imported.sourceTarget });
    assert.equal((await ensure(id, 'swap')).ok, false);
    assert.equal(removals, 1);
    assert.equal(current().durangoWorkspace, undefined);
    mode = 'success';
    update({ projectId: project.id });
    update({ sourceTarget: { ...imported.sourceTarget, isDefault: true } });
    assert.deepEqual(await ensure(id, 'moved default'), { ok: true });
    assert.equal(current().sourceTarget?.branch, targetBranch, 'the former default is now a secondary branch');
    assert.equal(current().sourceTarget?.isDefault, false);
    assert.equal(current().durangoWorkspace?.targetBranch, targetBranch);
    assert.equal(setup, false);

    assert.equal(canClearSourceTarget(current()), false);
    store().updateThreadTranscript(id, () => ({
      messages: [{ id: 'run', role: 'agent', kind: 'agent-run', status: 'done', content: 'Previous work' }],
    }));
    assert.ok(current().summary.lastAgentRun);
    update({ durangoWorkspace: undefined, agentSessionIds: {} });
    assert.equal(canChooseSourceTarget(current()), false);
    assert.equal(canClearSourceTarget(current()), true, 'stale imported target can be cleared');
    assert.equal(canClearSourceTarget({ ...current(), status: 'running' }), false);
    update(handoverSourceTargetPatch(imported.sourceTarget, imported.durangoWorkspace, current()));
    assert.ok(current().durangoWorkspaceRemovedAt);
    assert.equal(canChooseSourceTarget(current()), true);
    const beforeRestart = creates;
    assert.deepEqual(await ensure(id, 'continue'), { ok: true });
    assert.equal(creates, beforeRestart + 1);
    assert.equal(current().durangoWorkspace?.targetBranch, targetBranch);

    console.log('test-thread-handover: all assertions passed');
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
};

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
