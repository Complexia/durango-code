// Antigravity session files & `agy conversations list`/`clean` unit tests.
//   node --no-warnings scripts/test-antigravity-session-files.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildConversationsCleanArgs,
  buildConversationsListArgs,
  cleanAntigravityConversations,
  isAntigravityVersionAtLeast,
  listAntigravityConversations,
  parseConversationsCleanOutput,
  parseConversationsListOutput,
  parseHumanBytes,
  removeAntigravitySessionFiles,
  sweepOrphanAntigravityTempSessions,
} from '../src/main/antigravity-session-files.js';

// --- Version & byte parsing --------------------------------------------------
assert.equal(isAntigravityVersionAtLeast('1.5.19'), true);
assert.equal(isAntigravityVersionAtLeast('1.5.20'), true);
assert.equal(isAntigravityVersionAtLeast('1.6.0'), true);
assert.equal(isAntigravityVersionAtLeast('2.0.0'), true);
assert.equal(isAntigravityVersionAtLeast('1.5.18'), false);
assert.equal(isAntigravityVersionAtLeast('1.4.99'), false);
assert.equal(isAntigravityVersionAtLeast(null), false);

assert.equal(parseHumanBytes('0 B'), 0);
assert.equal(parseHumanBytes('512 B'), 512);
assert.equal(parseHumanBytes('992.0 KB'), Math.round(992 * 1024));
assert.equal(parseHumanBytes('47.5 MB'), Math.round(47.5 * 1024 * 1024));
assert.equal(parseHumanBytes('1.5 GB'), Math.round(1.5 * 1024 ** 3));
assert.equal(parseHumanBytes('nonsense'), 0);

// --- Safe argv construction & validation -------------------------------------
assert.deepEqual(buildConversationsListArgs(), ['conversations', 'list', '--limit', '20', '--sort', 'size']);
assert.deepEqual(buildConversationsListArgs({ limit: 0, sort: 'age' }), [
  'conversations',
  'list',
  '--limit',
  '0',
  '--sort',
  'age',
]);
assert.throws(() => buildConversationsListArgs({ limit: -1 }), /Invalid limit/);
assert.throws(() => buildConversationsListArgs({ sort: 'size; rm -rf /' }), /Invalid sort/);

assert.deepEqual(
  buildConversationsCleanArgs({ dryRun: true, olderThan: '30d', keepRecent: 20 }),
  ['conversations', 'clean', '--dry-run', '--older-than', '30d', '--keep-recent', '20']
);
assert.deepEqual(
  buildConversationsCleanArgs({ dryRun: false, minSize: '50mb', keepRecent: 10 }),
  ['conversations', 'clean', '--yes', '--keep-recent', '10', '--min-size', '50MB']
);
assert.deepEqual(
  buildConversationsCleanArgs({ dryRun: false, ids: ['27a45999-4dd3-4ace-a5bc-a2e4fa69b04b'] }),
  ['conversations', 'clean', '--yes', '--', '27a45999-4dd3-4ace-a5bc-a2e4fa69b04b']
);
// Default is dry-run even when dryRun omitted.
assert.equal(buildConversationsCleanArgs({ olderThan: '7d' })[2], '--dry-run');
// Refuses empty filters (prevents accidental wipe-all).
assert.throws(() => buildConversationsCleanArgs({ dryRun: false }), /at least one filter/);
assert.throws(() => buildConversationsCleanArgs({ dryRun: false, keepRecent: 5 }), /at least one filter/);
// Rejects flag injection & invalid durations/sizes/ids.
assert.throws(() => buildConversationsCleanArgs({ ids: ['--yes'] }), /Invalid conversation id/);
assert.throws(() => buildConversationsCleanArgs({ ids: ['-f'] }), /Invalid conversation id/);
assert.throws(() => buildConversationsCleanArgs({ ids: ['../etc/passwd'] }), /Invalid conversation id/);
assert.throws(() => buildConversationsCleanArgs({ ids: ['id with space'] }), /Invalid conversation id/);
assert.throws(() => buildConversationsCleanArgs({ olderThan: '30d && whoami' }), /Invalid olderThan/);
assert.throws(() => buildConversationsCleanArgs({ minSize: '50MB;id' }), /Invalid minSize/);

// --- Output parsers (exact agy 1.5.19 formats) -------------------------------
const sampleListStdout = `Saved conversations: 93 (total 538.0 MB)

ID                                    SIZE     MODIFIED          STATUS  TITLE
27a45999-4dd3-4ace-a5bc-a2e4fa69b04b  47.5 MB  2026-11-28 00:22  idle    FutureMail Agent Channel Implementation
6ec66cb2-f4fa-4076-8edf-cb991d5d90a0  992.0 KB  2026-11-28 18:10  idle    Bot Request Resolution Feedback UX

Showing 2 of 93 conversations (use --limit 0 to show all).
`;
const parsedList = parseConversationsListOutput(sampleListStdout);
assert.equal(parsedList.totalCount, 93);
assert.equal(parsedList.totalSizeLabel, '538.0 MB');
assert.equal(parsedList.totalBytes, Math.round(538.0 * 1024 * 1024));
assert.equal(parsedList.conversations.length, 2);
assert.deepEqual(parsedList.conversations[0], {
  id: '27a45999-4dd3-4ace-a5bc-a2e4fa69b04b',
  sizeLabel: '47.5 MB',
  sizeBytes: Math.round(47.5 * 1024 * 1024),
  modifiedAt: '2026-11-28 00:22',
  status: 'idle',
  title: 'FutureMail Agent Channel Implementation',
});
assert.equal(parsedList.conversations[1].sizeBytes, Math.round(992 * 1024));

const emptyList = parseConversationsListOutput('No saved conversations.\n');
assert.equal(emptyList.totalCount, 0);
assert.equal(emptyList.totalBytes, 0);
assert.deepEqual(emptyList.conversations, []);

const sampleCleanDryRunStdout = `Matched 2 main conversation(s) and 2 subagent(s) to delete (80.5 MB on disk):
  ID                                       SIZE     MODIFIED    ROLE      TITLE
  27a45999-4dd3-4ace-a5bc-a2e4fa69b04b     47.5 MB  2026-11-28  main      FutureMail Agent Channel Implementation (56.1 MB with subagents)
  ├─ c09770b0-3a2e-4612-8d2c-05f0deb774a3  6.3 MB   2026-11-27  subagent  (untitled)
  └─ 8ede8988-c607-4bbd-a9a2-41ab447b5740  2.3 MB   2026-11-28  subagent  (untitled)
  6ec66cb2-f4fa-4076-8edf-cb991d5d90a0     24.4 MB  2026-11-28  main      Bot Request Resolution Feedback UX

Dry run only; no changes made.
`;
const parsedClean = parseConversationsCleanOutput(sampleCleanDryRunStdout, { dryRun: true });
assert.equal(parsedClean.dryRun, true);
assert.equal(parsedClean.matchedMain, 2);
assert.equal(parsedClean.matchedSubagents, 2);
assert.equal(parsedClean.totalMatched, 4);
assert.equal(parsedClean.totalSizeLabel, '80.5 MB');
assert.equal(parsedClean.items.length, 4);
assert.equal(parsedClean.items[0].role, 'main');
assert.equal(parsedClean.items[0].parentId, null);
assert.equal(parsedClean.items[1].role, 'subagent');
assert.equal(parsedClean.items[1].id, 'c09770b0-3a2e-4612-8d2c-05f0deb774a3');
assert.equal(parsedClean.items[1].parentId, '27a45999-4dd3-4ace-a5bc-a2e4fa69b04b');
assert.equal(parsedClean.items[2].parentId, '27a45999-4dd3-4ace-a5bc-a2e4fa69b04b');
assert.equal(parsedClean.items[3].role, 'main');
assert.equal(parsedClean.items[3].parentId, null);

const noMatchClean = parseConversationsCleanOutput('No conversations matched.\n', { dryRun: true });
assert.equal(noMatchClean.totalMatched, 0);
assert.equal(noMatchClean.items.length, 0);

// --- CLI wrappers (mocked execFile: supported, older version, error) ---------
const calls = [];
const mockExecOk = async (cmd, args) => {
  calls.push({ cmd, args });
  if (args[0] === '--version') return { stdout: '1.5.19\n', stderr: '' };
  if (args[1] === 'list') return { stdout: sampleListStdout, stderr: '' };
  if (args[1] === 'clean') return { stdout: sampleCleanDryRunStdout, stderr: '' };
  throw new Error(`unexpected args: ${args.join(' ')}`);
};

const listRes = await listAntigravityConversations({ limit: 5, sort: 'age', execFile: mockExecOk, command: '/usr/bin/agy' });
assert.equal(listRes.ok, true);
assert.equal(listRes.totalCount, 93);
assert.deepEqual(calls.at(-1).args, ['conversations', 'list', '--limit', '5', '--sort', 'age']);

const cleanRes = await cleanAntigravityConversations({
  dryRun: true,
  olderThan: '30d',
  keepRecent: 20,
  execFile: mockExecOk,
  command: '/usr/bin/agy',
});
assert.equal(cleanRes.ok, true);
assert.equal(cleanRes.matchedMain, 2);
assert.deepEqual(calls.at(-1).args, [
  'conversations',
  'clean',
  '--dry-run',
  '--older-than',
  '30d',
  '--keep-recent',
  '20',
]);

const mockExecOld = async (_cmd, args) => {
  if (args[0] === '--version') return { stdout: '1.5.18\n', stderr: '' };
  throw new Error('should not invoke conversations on < 1.5.19');
};
const oldRes = await listAntigravityConversations({ execFile: mockExecOld, command: '/usr/bin/agy' });
assert.equal(oldRes.ok, false);
assert.equal(oldRes.reason, 'unsupported-version');
assert.equal(oldRes.version, '1.5.18');

// --- removeAntigravitySessionFiles & sweepOrphanAntigravityTempSessions ------
const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sess-files-test-')));
try {
  const cliHome = path.join(tmpRoot, 'cli-home');
  const convDir = path.join(cliHome, 'conversations');
  const brainDir = path.join(cliHome, 'brain', 'sess-cli-1');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  const wsA = path.join(tmpRoot, 'workspace-a');
  fs.mkdirSync(wsA, { recursive: true });
  fs.writeFileSync(path.join(convDir, 'sess-cli-1.db'), 'db-bytes');
  fs.writeFileSync(path.join(convDir, 'sess-cli-1.meta'), JSON.stringify({ workspaces: [wsA] }));
  fs.writeFileSync(path.join(brainDir, 'notes.txt'), 'hello');

  // 1. Mismatched workspace refuses deletion & never calls CLI.
  const cliInvocations = [];
  const spyExec = async (_cmd, args) => {
    cliInvocations.push(args);
    if (args[0] === '--version') return { stdout: '1.5.19\n', stderr: '' };
    return { stdout: 'Deleted 1 main conversation(s) (1.0 KB freed)\n', stderr: '' };
  };
  const wrongWs = await removeAntigravitySessionFiles({
    sessionId: 'sess-cli-1',
    cwd: path.join(tmpRoot, 'other-ws'),
    cliHome,
    execFile: spyExec,
    command: '/usr/bin/agy',
  });
  assert.equal(wrongWs.removed, false);
  assert.equal(cliInvocations.length, 0, 'never invokes CLI if workspace verification fails');

  // 2. Verified workspace prefers `agy conversations clean --yes -- <id>` on >= 1.5.19.
  const cliRemove = await removeAntigravitySessionFiles({
    sessionId: 'sess-cli-1',
    cwd: wsA,
    cliHome,
    execFile: spyExec,
    command: '/usr/bin/agy',
  });
  assert.equal(cliRemove.removed, true);
  assert.equal(cliRemove.method, 'cli');
  assert.deepEqual(cliInvocations.at(-1), ['conversations', 'clean', '--yes', '--', 'sess-cli-1']);

  // 3. Falls back to direct symlink-safe file deletion when `agy` is older or fails.
  const fallbackOld = await removeAntigravitySessionFiles({
    sessionId: 'sess-cli-1',
    cwd: wsA,
    cliHome,
    execFile: mockExecOld,
    command: '/usr/bin/agy',
  });
  assert.equal(fallbackOld.removed, true);
  assert.equal(fallbackOld.method, 'fallback');
  assert.equal(fs.existsSync(path.join(convDir, 'sess-cli-1.db')), false, 'fallback removed .db');
  assert.equal(fs.existsSync(brainDir), false, 'fallback removed brain/<id>');

  // 4. Orphan temp sweep prefers CLI batch on >= 1.5.19 and falls back on CLI failure.
  const ownedGone = path.join(os.tmpdir(), `durango-agy-models-gone-${Date.now()}`);
  const userGone = path.join(os.tmpdir(), `random-user-tmp-${Date.now()}`);
  fs.writeFileSync(path.join(convDir, 'orphan-1.db'), 'x');
  fs.writeFileSync(path.join(convDir, 'orphan-1.meta'), JSON.stringify({ workspaces: [ownedGone] }));
  fs.writeFileSync(path.join(convDir, 'user-1.db'), 'x');
  fs.writeFileSync(path.join(convDir, 'user-1.meta'), JSON.stringify({ workspaces: [userGone] }));

  cliInvocations.length = 0;
  const sweepCli = await sweepOrphanAntigravityTempSessions({
    cliHome,
    execFile: spyExec,
    command: '/usr/bin/agy',
  });
  assert.deepEqual(sweepCli.removed, ['orphan-1']);
  assert.equal(sweepCli.method, 'cli');
  assert.deepEqual(cliInvocations.at(-1), ['conversations', 'clean', '--yes', '--', 'orphan-1']);

  const mockExecFail = async (_cmd, args) => {
    if (args[0] === '--version') return { stdout: '1.5.19\n', stderr: '' };
    const err = new Error('boom');
    err.stderr = 'database locked';
    throw err;
  };
  const sweepFallback = await sweepOrphanAntigravityTempSessions({
    cliHome,
    execFile: mockExecFail,
    command: '/usr/bin/agy',
  });
  assert.deepEqual(sweepFallback.removed, ['orphan-1']);
  assert.equal(sweepFallback.method, 'fallback');
  assert.equal(fs.existsSync(path.join(convDir, 'orphan-1.db')), false);
  assert.equal(fs.existsSync(path.join(convDir, 'user-1.db')), true, 'preserves non-Durango temp sessions');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('antigravity session files tests: ok');
