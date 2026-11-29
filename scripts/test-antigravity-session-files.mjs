// Antigravity session files & `agy conversations list`/`clean` unit tests.
//   node --no-warnings scripts/test-antigravity-session-files.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildConversationsCleanArgs,
  buildConversationsListArgs,
  buildSingleConversationCleanArgs,
  buildSingleConversationCleanDryRunArgs,
  cleanAntigravityConversations,
  createAntigravityCleanupController,
  deleteSingleAntigravityConversation,
  isAntigravityVersionAtLeast,
  listAntigravityConversations,
  parseConversationsCleanOutput,
  parseConversationsListOutput,
  parseHumanBytes,
  removeAntigravitySessionFiles,
  sweepOrphanAntigravityTempSessions,
} from '../src/main/antigravity-session-files.js';
import {
  ANTIGRAVITY_STORAGE_THRESHOLD_PRESETS,
  collectAntigravityCleanupTargets,
  evaluateStorageThreshold,
  formatEditableStorageThreshold,
  formatStorageBytes,
  getLocalAntigravitySessionId,
  getProtectedAntigravitySessionIds,
  parseStorageThresholdInput,
  thresholdPresetValueForBytes,
} from '../src/antigravity-storage-helpers.js';
import { createAntigravitySessionManager } from '../src/main/antigravity-session-manager.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

// 100% synthetic fixture IDs (never real local conversation IDs or titles).
const ID_ALPHA = '11111111-1111-4111-8111-111111111111';
const ID_SUB_1 = '22222222-2222-4222-8222-222222222222';
const ID_SUB_2 = '33333333-3333-4333-8333-333333333333';
const ID_BETA = '44444444-4444-4444-8444-444444444444';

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
assert.equal(parseHumanBytes('42.5 MB'), Math.round(42.5 * 1024 * 1024));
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
  buildConversationsCleanArgs({ dryRun: false, ids: [ID_ALPHA] }),
  ['conversations', 'clean', '--yes', '--', ID_ALPHA]
);
// Default is dry-run even when dryRun omitted.
assert.equal(buildConversationsCleanArgs({ olderThan: '7d' })[2], '--dry-run');
// Refuses empty filters & malformed ids types (prevents accidental wipe-all).
assert.throws(() => buildConversationsCleanArgs({ dryRun: false }), /at least one filter/);
assert.throws(() => buildConversationsCleanArgs({ dryRun: false, keepRecent: 5 }), /at least one filter/);
assert.throws(() => buildConversationsCleanArgs({ dryRun: true, olderThan: '30d', ids: ID_ALPHA }), /Invalid ids/);
// Rejects flag injection & invalid durations/sizes/ids.
assert.throws(() => buildConversationsCleanArgs({ ids: ['--yes'] }), /Invalid conversation id/);
assert.throws(() => buildConversationsCleanArgs({ ids: ['-f'] }), /Invalid conversation id/);
assert.throws(() => buildConversationsCleanArgs({ ids: ['../etc/passwd'] }), /Invalid conversation id/);
assert.throws(() => buildConversationsCleanArgs({ ids: ['id with space'] }), /Invalid conversation id/);
assert.throws(() => buildConversationsCleanArgs({ olderThan: '30d && whoami' }), /Invalid olderThan/);
assert.throws(() => buildConversationsCleanArgs({ minSize: '50MB;id' }), /Invalid minSize/);

// --- Output parsers (exact agy 1.5.19 formats with synthetic fixtures) -------
const sampleListStdout = `Saved conversations: 12 (total 128.0 MB)

ID                                    SIZE      MODIFIED          STATUS  TITLE
${ID_ALPHA}  42.5 MB   2026-10-12 09:15  idle    Sample conversation alpha
${ID_BETA}  992.0 KB  2026-10-12 14:30  idle    Sample conversation beta

Showing 2 of 12 conversations (use --limit 0 to show all).
`;
const parsedList = parseConversationsListOutput(sampleListStdout);
assert.equal(parsedList.totalCount, 12);
assert.equal(parsedList.totalSizeLabel, '128.0 MB');
assert.equal(parsedList.totalBytes, Math.round(128.0 * 1024 * 1024));
assert.equal(parsedList.conversations.length, 2);
assert.deepEqual(parsedList.conversations[0], {
  id: ID_ALPHA,
  sizeLabel: '42.5 MB',
  sizeBytes: Math.round(42.5 * 1024 * 1024),
  modifiedAt: '2026-10-12 09:15',
  status: 'idle',
  title: 'Sample conversation alpha',
});
assert.equal(parsedList.conversations[1].sizeBytes, Math.round(992 * 1024));

const emptyList = parseConversationsListOutput('No saved conversations.\n');
assert.equal(emptyList.totalCount, 0);
assert.equal(emptyList.totalBytes, 0);
assert.deepEqual(emptyList.conversations, []);
assert.throws(
  () => parseConversationsListOutput('unexpected banner output\n'),
  /Unrecognized output/,
  'unrecognized list output fails instead of returning 0'
);

const sampleCleanDryRunStdout = `Matched 2 main conversation(s) and 2 subagent(s) to delete (75.0 MB on disk):
  ID                                       SIZE     MODIFIED    ROLE      TITLE
  ${ID_ALPHA}     42.5 MB  2026-10-12  main      Sample conversation alpha (51.0 MB with subagents)
  ├─ ${ID_SUB_1}  6.0 MB   2026-10-11  subagent  (untitled)
  └─ ${ID_SUB_2}  2.5 MB   2026-10-12  subagent  (untitled)
  ${ID_BETA}     24.0 MB  2026-10-12  main      Sample conversation beta

Dry run only; no changes made.
`;
const parsedClean = parseConversationsCleanOutput(sampleCleanDryRunStdout, { dryRun: true });
assert.equal(parsedClean.dryRun, true);
assert.equal(parsedClean.matchedMain, 2);
assert.equal(parsedClean.matchedSubagents, 2);
assert.equal(parsedClean.totalMatched, 4);
assert.equal(parsedClean.totalSizeLabel, '75.0 MB');
assert.equal(parsedClean.items.length, 4);
assert.equal(parsedClean.items[0].role, 'main');
assert.equal(parsedClean.items[0].parentId, null);
assert.equal(parsedClean.items[1].role, 'subagent');
assert.equal(parsedClean.items[1].id, ID_SUB_1);
assert.equal(parsedClean.items[1].parentId, ID_ALPHA);
assert.equal(parsedClean.items[2].parentId, ID_ALPHA);
assert.equal(parsedClean.items[3].role, 'main');
assert.equal(parsedClean.items[3].parentId, null);

// Single-child / subagent-only reconciliation.
const singleSubagentClean = parseConversationsCleanOutput(
  `Matched 1 conversation(s) to delete (6.0 MB on disk):
  ID                                       SIZE    MODIFIED    ROLE      TITLE
  ${ID_SUB_1}  6.0 MB  2026-10-11  subagent  (untitled)

Dry run only; no changes made.
`,
  { dryRun: true }
);
assert.equal(singleSubagentClean.matchedMain, 0, 'reconciles single subagent row as 0 main');
assert.equal(singleSubagentClean.matchedSubagents, 1, 'reconciles single subagent row as 1 subagent');
assert.equal(singleSubagentClean.totalMatched, 1);

const noMatchClean = parseConversationsCleanOutput('No conversations matched.\n', { dryRun: true });
assert.equal(noMatchClean.totalMatched, 0);
assert.equal(noMatchClean.items.length, 0);
assert.throws(
  () => parseConversationsCleanOutput('some unexpected warning text\n', { dryRun: true }),
  /Unrecognized output/,
  'unrecognized clean output fails instead of returning 0'
);

// --- CLI wrappers (mocked execFile: supported, older version, parse error) ---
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
assert.equal(listRes.totalCount, 12);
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

const parseErrRes = await listAntigravityConversations({
  execFile: async (_cmd, args) =>
    args[0] === '--version' ? { stdout: '1.5.19\n', stderr: '' } : { stdout: 'garbled output\n', stderr: '' },
  command: '/usr/bin/agy',
});
assert.equal(parseErrRes.ok, false);
assert.equal(parseErrRes.reason, 'parse-error');

const mockExecOld = async (_cmd, args) => {
  if (args[0] === '--version') return { stdout: '1.5.18\n', stderr: '' };
  throw new Error('should not invoke conversations on < 1.5.19');
};
const oldRes = await listAntigravityConversations({ execFile: mockExecOld, command: '/usr/bin/agy' });
assert.equal(oldRes.ok, false);
assert.equal(oldRes.reason, 'unsupported-version');
assert.equal(oldRes.version, '1.5.18');

// --- Preview-token bound cleanup controller (Settings IPC safety) ------------
{
  let nowMs = 1_000_000;
  const controllerCalls = [];
  let extraVerifyItem = null;
  const controller = createAntigravityCleanupController({
    nowFn: () => nowMs,
    previewTtlMs: 60_000,
    cleanFn: async (opts) => {
      controllerCalls.push(opts);
      const baseItems = [
        { id: ID_ALPHA, sizeLabel: '42.5 MB', sizeBytes: 42, modifiedAt: '2026-10-12', role: 'main', parentId: null, title: 'Sample conversation alpha' },
        { id: ID_SUB_1, sizeLabel: '6.0 MB', sizeBytes: 6, modifiedAt: '2026-10-11', role: 'subagent', parentId: ID_ALPHA, title: '(untitled)' },
      ];
      if (opts.dryRun && extraVerifyItem) {
        return {
          ok: true,
          supported: true,
          version: '1.5.19',
          dryRun: true,
          matchedMain: 1,
          matchedSubagents: 2,
          totalMatched: 3,
          totalBytes: 50,
          totalSizeLabel: '50.0 MB',
          items: [...baseItems, extraVerifyItem],
        };
      }
      return {
        ok: true,
        supported: true,
        version: '1.5.19',
        dryRun: Boolean(opts.dryRun),
        matchedMain: 1,
        matchedSubagents: 1,
        totalMatched: 2,
        totalBytes: 48,
        totalSizeLabel: '48.5 MB',
        items: baseItems,
      };
    },
  });

  // Malformed ids rejected strictly instead of silently dropped.
  const badIds = await controller.handleClean({ dryRun: true, olderThan: '30d', ids: 'not-an-array' });
  assert.equal(badIds.ok, false);
  assert.equal(badIds.reason, 'invalid-args');

  // Destructive delete without preview token is refused.
  const noToken = await controller.handleClean({ dryRun: false, olderThan: '30d', keepRecent: 20 });
  assert.equal(noToken.ok, false);
  assert.equal(noToken.reason, 'preview-expired');

  // Dry-run mints token; confirmed delete uses ONLY exact main IDs, never age/size filters.
  const preview = await controller.handleClean({ dryRun: true, olderThan: '30d', keepRecent: 20 });
  assert.equal(preview.ok, true);
  assert.ok(typeof preview.previewToken === 'string' && preview.previewToken.length > 0);
  controllerCalls.length = 0;

  const deleted = await controller.handleClean({
    dryRun: false,
    previewToken: preview.previewToken,
    olderThan: '1d', // must be ignored!
  });
  assert.equal(deleted.ok, true);
  assert.deepEqual(controllerCalls[0], { dryRun: true, ids: [ID_ALPHA] }, 're-verifies exact previewed IDs');
  assert.deepEqual(controllerCalls[1], { dryRun: false, ids: [ID_ALPHA] }, 'deletes exact previewed IDs only');

  // Token cannot be replayed.
  const replay = await controller.handleClean({ dryRun: false, previewToken: preview.previewToken });
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, 'preview-expired');

  // Expired token is rejected.
  const preview2 = await controller.handleClean({ dryRun: true, olderThan: '30d' });
  nowMs += 60_001;
  const expired = await controller.handleClean({ dryRun: false, previewToken: preview2.previewToken });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, 'preview-expired');

  // If cascade set grows after preview, delete aborts with preview-stale.
  const preview3 = await controller.handleClean({ dryRun: true, olderThan: '30d' });
  extraVerifyItem = {
    id: ID_SUB_2,
    sizeLabel: '2.5 MB',
    sizeBytes: 2,
    modifiedAt: '2026-10-12',
    role: 'subagent',
    parentId: ID_ALPHA,
    title: '(untitled)',
  };
  const stale = await controller.handleClean({ dryRun: false, previewToken: preview3.previewToken });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'preview-stale');

  // Abbreviated IDs in preview output refuse to mint a destructive token.
  const abbrevController = createAntigravityCleanupController({
    cleanFn: async () => ({
      ok: true,
      supported: true,
      version: '1.5.19',
      dryRun: true,
      matchedMain: 1,
      matchedSubagents: 0,
      totalMatched: 1,
      totalBytes: 10,
      totalSizeLabel: '10 B',
      items: [{ id: '11111111…', sizeLabel: '10 B', sizeBytes: 10, modifiedAt: '2026-10-12', role: 'main', parentId: null, title: 'x' }],
    }),
  });
  const abbrevRes = await abbrevController.handleClean({ dryRun: true, olderThan: '30d' });
  assert.equal(abbrevRes.ok, false);
  assert.equal(abbrevRes.reason, 'parse-error');
}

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
    if (args.includes('--dry-run')) {
      const targetId = args.at(-1);
      return {
        stdout: `Matched 1 main conversation(s) to delete (1.0 KB on disk):\n  ID  SIZE  MODIFIED  ROLE  TITLE\n  ${targetId}  1.0 KB  2026-10-12  main  Temp\nDry run only; no changes made.\n`,
        stderr: '',
      };
    }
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

  // 2. Verified workspace runs dry-run first, then `agy conversations clean --yes -- <id>` on >= 1.5.19.
  const cliRemove = await removeAntigravitySessionFiles({
    sessionId: 'sess-cli-1',
    cwd: wsA,
    cliHome,
    execFile: spyExec,
    command: '/usr/bin/agy',
  });
  assert.equal(cliRemove.removed, true);
  assert.equal(cliRemove.method, 'cli');
  const removeCleanCalls = cliInvocations.filter((args) => args[0] === 'conversations');
  assert.deepEqual(removeCleanCalls, [
    ['conversations', 'clean', '--dry-run', '--', 'sess-cli-1'],
    ['conversations', 'clean', '--yes', '--', 'sess-cli-1'],
  ]);

  // 3. Operational error (e.g. locked DB) does NOT fall back to unlinking files behind live DB.
  const mockExecLocked = async (_cmd, args) => {
    if (args[0] === '--version') return { stdout: '1.5.19\n', stderr: '' };
    const err = new Error('SQLITE_BUSY');
    err.stderr = 'database is locked';
    throw err;
  };
  const lockedRemove = await removeAntigravitySessionFiles({
    sessionId: 'sess-cli-1',
    cwd: wsA,
    cliHome,
    execFile: mockExecLocked,
    command: '/usr/bin/agy',
  });
  assert.equal(lockedRemove.removed, false, 'does not unlink files after operational CLI error');
  assert.equal(lockedRemove.method, 'cli');
  assert.equal(fs.existsSync(path.join(convDir, 'sess-cli-1.db')), true, 'preserves .db on locked-DB error');

  // 4. Dry-run showing an unverified subagent cascade refuses `--yes` and falls back to deleting ONLY verified session.
  const unverifiedSubId = 'unverified-sub-1';
  fs.writeFileSync(path.join(convDir, `${unverifiedSubId}.db`), 'other-db');
  fs.writeFileSync(
    path.join(convDir, `${unverifiedSubId}.meta`),
    JSON.stringify({ workspaces: [path.join(tmpRoot, 'other-ws')] })
  );
  const cascadeCalls = [];
  const mockCascadeExec = async (_cmd, args) => {
    cascadeCalls.push(args);
    if (args[0] === '--version') return { stdout: '1.5.19\n', stderr: '' };
    return {
      stdout: `Matched 1 main conversation(s) and 1 subagent(s) to delete (2.0 KB on disk):
  ID  SIZE  MODIFIED  ROLE  TITLE
  sess-cli-1  1.0 KB  2026-10-12  main  Temp
  └─ ${unverifiedSubId}  1.0 KB  2026-10-12  subagent  (untitled)
Dry run only; no changes made.
`,
      stderr: '',
    };
  };
  const cascadeRes = await removeAntigravitySessionFiles({
    sessionId: 'sess-cli-1',
    cwd: wsA,
    cliHome,
    execFile: mockCascadeExec,
    command: '/usr/bin/agy',
  });
  assert.equal(cascadeRes.removed, true);
  assert.equal(cascadeRes.method, 'fallback', 'falls back to verified-only removal when CLI would cascade to unverified child');
  assert.equal(
    cascadeCalls.some((args) => args.includes('--yes')),
    false,
    'never invokes --yes when unverified child would be cascaded'
  );
  assert.equal(fs.existsSync(path.join(convDir, 'sess-cli-1.db')), false, 'removes verified session');
  assert.equal(fs.existsSync(path.join(convDir, `${unverifiedSubId}.db`)), true, 'preserves unverified child session');

  // 5. Falls back to direct symlink-safe file deletion when `agy` is older (< 1.5.19).
  fs.writeFileSync(path.join(convDir, 'sess-old-1.db'), 'db-bytes');
  fs.writeFileSync(path.join(convDir, 'sess-old-1.meta'), JSON.stringify({ workspaces: [wsA] }));
  const fallbackOld = await removeAntigravitySessionFiles({
    sessionId: 'sess-old-1',
    cwd: wsA,
    cliHome,
    execFile: mockExecOld,
    command: '/usr/bin/agy',
  });
  assert.equal(fallbackOld.removed, true);
  assert.equal(fallbackOld.method, 'fallback');
  assert.equal(fs.existsSync(path.join(convDir, 'sess-old-1.db')), false, 'fallback removed .db');

  // 6. Orphan temp sweep: CLI on >= 1.5.19, no destructive unlink on operational error, respects excluded subagents.
  const ownedGone = path.join(os.tmpdir(), `durango-agy-models-gone-${Date.now()}`);
  const userGone = path.join(os.tmpdir(), `random-user-tmp-${Date.now()}`);
  fs.writeFileSync(path.join(convDir, 'orphan-1.db'), 'x');
  fs.writeFileSync(path.join(convDir, 'orphan-1.meta'), JSON.stringify({ workspaces: [ownedGone] }));
  fs.writeFileSync(path.join(convDir, 'orphan-excl-sub.db'), 'x');
  fs.writeFileSync(path.join(convDir, 'orphan-excl-sub.meta'), JSON.stringify({ workspaces: [ownedGone] }));
  fs.writeFileSync(path.join(convDir, 'user-1.db'), 'x');
  fs.writeFileSync(path.join(convDir, 'user-1.meta'), JSON.stringify({ workspaces: [userGone] }));

  cliInvocations.length = 0;
  const sweepCli = await sweepOrphanAntigravityTempSessions({
    cliHome,
    excludeSessionIds: ['orphan-excl-sub'],
    execFile: spyExec,
    command: '/usr/bin/agy',
  });
  assert.deepEqual(sweepCli.removed, ['orphan-1']);
  assert.equal(sweepCli.method, 'cli');
  const sweepCleanCalls = cliInvocations.filter((args) => args[0] === 'conversations');
  assert.deepEqual(sweepCleanCalls, [
    ['conversations', 'clean', '--dry-run', '--', 'orphan-1'],
    ['conversations', 'clean', '--yes', '--', 'orphan-1'],
  ]);

  // Operational failure during sweep does NOT unlink files behind live DB.
  const sweepLocked = await sweepOrphanAntigravityTempSessions({
    cliHome,
    excludeSessionIds: ['orphan-excl-sub'],
    execFile: mockExecLocked,
    command: '/usr/bin/agy',
  });
  assert.deepEqual(sweepLocked.removed, [], 'does not fall back to unlink on locked DB error');
  assert.equal(fs.existsSync(path.join(convDir, 'orphan-1.db')), true);

  // If CLI dry-run would cascade into an explicitly excluded subagent, sweep falls back to verified-only removal.
  const exclCascadeCalls = [];
  const sweepExcludedCascade = await sweepOrphanAntigravityTempSessions({
    cliHome,
    excludeSessionIds: ['orphan-excl-sub'],
    execFile: async (_cmd, args) => {
      exclCascadeCalls.push(args);
      if (args[0] === '--version') return { stdout: '1.5.19\n', stderr: '' };
      return {
        stdout: `Matched 1 main conversation(s) and 1 subagent(s) to delete (2.0 KB on disk):
  ID  SIZE  MODIFIED  ROLE  TITLE
  orphan-1  1.0 KB  2026-10-12  main  Temp
  └─ orphan-excl-sub  1.0 KB  2026-10-12  subagent  (untitled)
Dry run only; no changes made.
`,
        stderr: '',
      };
    },
    command: '/usr/bin/agy',
  });
  assert.deepEqual(sweepExcludedCascade.removed, ['orphan-1']);
  assert.equal(sweepExcludedCascade.method, 'fallback');
  assert.equal(exclCascadeCalls.some((a) => a.includes('--yes')), false);
  assert.equal(fs.existsSync(path.join(convDir, 'orphan-1.db')), false);
  assert.equal(fs.existsSync(path.join(convDir, 'orphan-excl-sub.db')), true, 'preserves excluded subagent');
  assert.equal(fs.existsSync(path.join(convDir, 'user-1.db')), true, 'preserves non-Durango temp sessions');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

// --- Follow-up 4: Single-session thread-delete sync & safety invariants ------
assert.deepEqual(buildSingleConversationCleanArgs(ID_ALPHA), [
  'conversations',
  'clean',
  '--yes',
  '--',
  ID_ALPHA,
]);
// Strictly rejects flags, empty IDs, path traversal, multi-ID injection, truncated IDs, non-strings.
for (const badId of [
  '',
  '   ',
  null,
  undefined,
  [ID_ALPHA],
  '--yes',
  '-f',
  '--older-than',
  '../etc/passwd',
  `${ID_ALPHA} ${ID_BETA}`,
  `${ID_ALPHA};whoami`,
  `${ID_ALPHA}\n${ID_BETA}`,
  '11111111...',
  '11111111…',
]) {
  assert.throws(
    () => buildSingleConversationCleanArgs(badId),
    /Invalid Antigravity session id/,
    `rejects unsafe session id: ${String(badId)}`
  );
}

// Ordered warm-session eviction + exact-ID dry-run cascade guard BEFORE invoking `agy conversations clean --yes -- <id>`.
assert.deepEqual(buildSingleConversationCleanDryRunArgs(ID_ALPHA), [
  'conversations',
  'clean',
  '--dry-run',
  '--',
  ID_ALPHA,
]);

const singleDryRunStdout = `Matched 1 main conversation(s) to delete (12.0 MB on disk):
  ID                                    SIZE     MODIFIED    ROLE  TITLE
  ${ID_ALPHA}  12.0 MB  2026-10-12  main  Sample conversation alpha

Dry run only; no changes made.
`;

const deleteTrace = [];
const singleDeleteOk = await deleteSingleAntigravityConversation({
  sessionId: ID_ALPHA,
  remainingSessionIds: [ID_BETA],
  closeWarmSession: async (id) => {
    deleteTrace.push(`close:${id}`);
  },
  execFile: async (_cmd, args) => {
    deleteTrace.push(`exec:${args.join(' ')}`);
    if (args[0] === '--version') return { stdout: '1.5.19\n', stderr: '' };
    assert.equal(args.includes('--older-than'), false);
    assert.equal(args.includes('--min-size'), false);
    assert.equal(args.includes('--keep-recent'), false);
    if (args.includes('--dry-run')) {
      assert.deepEqual(args, ['conversations', 'clean', '--dry-run', '--', ID_ALPHA]);
      return { stdout: singleDryRunStdout, stderr: '' };
    }
    assert.deepEqual(args, ['conversations', 'clean', '--yes', '--', ID_ALPHA]);
    return {
      stdout: `Deleted 1 main conversation(s) (12.0 MB freed)\n`,
      stderr: '',
    };
  },
  command: '/usr/bin/agy',
});
assert.equal(singleDeleteOk.ok, true);
assert.equal(singleDeleteOk.alreadyRemoved, false);
assert.equal(singleDeleteOk.totalSizeLabel, '12.0 MB');
assert.deepEqual(deleteTrace, [
  'exec:--version',
  `close:${ID_ALPHA}`,
  `exec:conversations clean --dry-run -- ${ID_ALPHA}`,
  `exec:conversations clean --yes -- ${ID_ALPHA}`,
]);

// Dry-run returning 0 matches treats conversation as already removed without invoking --yes.
const dryRunZeroCalls = [];
const singleDeleteDryRunZero = await deleteSingleAntigravityConversation({
  sessionId: ID_ALPHA,
  remainingSessionIds: [],
  execFile: async (_cmd, args) => {
    dryRunZeroCalls.push(args);
    if (args[0] === '--version') return { stdout: '1.5.19\n', stderr: '' };
    return { stdout: 'No conversations matched.\n', stderr: '' };
  },
  command: '/usr/bin/agy',
});
assert.equal(singleDeleteDryRunZero.ok, true);
assert.equal(singleDeleteDryRunZero.alreadyRemoved, true);
assert.equal(
  dryRunZeroCalls.some((args) => args.includes('--yes')),
  false,
  'never invokes --yes when dry-run matches 0 conversations'
);

// Dry-run cascade abort: if a parent session would cascade-delete subagents, abort fail-closed and NEVER run --yes!
const cascadeAbortCalls = [];
const singleDeleteCascadeAbort = await deleteSingleAntigravityConversation({
  sessionId: ID_ALPHA,
  remainingSessionIds: [],
  execFile: async (_cmd, args) => {
    cascadeAbortCalls.push(args);
    if (args[0] === '--version') return { stdout: '1.5.19\n', stderr: '' };
    return {
      stdout: `Matched 1 main conversation(s) and 1 subagent(s) to delete (18.0 MB on disk):
  ID                                    SIZE     MODIFIED    ROLE      TITLE
  ${ID_ALPHA}  12.0 MB  2026-10-12  main      Parent conversation
  └─ ${ID_SUB_1}  6.0 MB   2026-10-12  subagent  (untitled)

Dry run only; no changes made.
`,
      stderr: '',
    };
  },
  command: '/usr/bin/agy',
});
assert.equal(singleDeleteCascadeAbort.ok, false);
assert.equal(singleDeleteCascadeAbort.reason, 'cascade-blocked');
assert.equal(
  cascadeAbortCalls.some((args) => args.includes('--yes')),
  false,
  'never invokes --yes when dry-run shows a subagent cascade'
);

// Dry-run unverifiable/truncated output abort: header without rows, truncated ID, or wrong ID all fail closed!
for (const [label, badDryRunStdout] of [
  ['header without rows', `Matched 1 main conversation(s) to delete (12.0 MB on disk):\nDry run only; no changes made.\n`],
  [
    'truncated ID row',
    `Matched 1 main conversation(s) to delete (12.0 MB on disk):
  ID         SIZE     MODIFIED    ROLE  TITLE
  11111111…  12.0 MB  2026-10-12  main  Truncated
Dry run only; no changes made.
`,
  ],
  [
    'mismatched ID row',
    `Matched 1 main conversation(s) to delete (12.0 MB on disk):
  ID                                    SIZE     MODIFIED    ROLE  TITLE
  ${ID_BETA}  12.0 MB  2026-10-12  main  Wrong conversation
Dry run only; no changes made.
`,
  ],
]) {
  const unverifiedCalls = [];
  const res = await deleteSingleAntigravityConversation({
    sessionId: ID_ALPHA,
    remainingSessionIds: [],
    execFile: async (_cmd, args) => {
      unverifiedCalls.push(args);
      if (args[0] === '--version') return { stdout: '1.5.19\n', stderr: '' };
      return { stdout: badDryRunStdout, stderr: '' };
    },
    command: '/usr/bin/agy',
  });
  assert.equal(res.ok, false, `aborts on ${label}`);
  assert.equal(res.reason, 'unverified-target', `reports unverified-target on ${label}`);
  assert.equal(
    unverifiedCalls.some((args) => args.includes('--yes')),
    false,
    `never invokes --yes on ${label}`
  );
}

// Teardown failure fails closed and never invokes agy conversations clean.
const teardownFailCalls = [];
const teardownFailed = await deleteSingleAntigravityConversation({
  sessionId: ID_ALPHA,
  remainingSessionIds: [],
  closeWarmSession: async () => {
    throw new Error('process refused to terminate');
  },
  execFile: async (_cmd, args) => {
    teardownFailCalls.push(args);
    if (args[0] === '--version') return { stdout: '1.5.19\n', stderr: '' };
    throw new Error('must never invoke clean after failed teardown');
  },
  command: '/usr/bin/agy',
});
assert.equal(teardownFailed.ok, false);
assert.equal(teardownFailed.reason, 'teardown-failed');
assert.equal(
  teardownFailCalls.some((args) => args[0] === 'conversations'),
  false,
  'never invokes agy conversations clean when teardown fails'
);

// Shared-session guard in main process refuses deletion and never calls agy or closes warm session.
let sharedCalled = false;
const singleDeleteShared = await deleteSingleAntigravityConversation({
  sessionId: ID_ALPHA,
  remainingSessionIds: [ID_ALPHA, ID_BETA],
  closeWarmSession: async () => {
    sharedCalled = true;
  },
  execFile: async () => {
    sharedCalled = true;
    return { stdout: '', stderr: '' };
  },
  command: '/usr/bin/agy',
});
assert.equal(singleDeleteShared.ok, false);
assert.equal(singleDeleteShared.skipped, true);
assert.equal(singleDeleteShared.reason, 'shared-session');
assert.equal(sharedCalled, false, 'shared-session guard never touches warm session or agy CLI');

// Invalid session ID returns invalid-session-id without calling agy.
const singleDeleteInvalid = await deleteSingleAntigravityConversation({
  sessionId: '--older-than=1d',
  execFile: async () => {
    throw new Error('should never invoke agy');
  },
  command: '/usr/bin/agy',
});
assert.equal(singleDeleteInvalid.ok, false);
assert.equal(singleDeleteInvalid.reason, 'invalid-session-id');

// Already-removed conversation on disk (`Error: conversation "<id>" not found`) handled gracefully.
const singleDeleteAlreadyGone = await deleteSingleAntigravityConversation({
  sessionId: ID_ALPHA,
  execFile: async (_cmd, args) => {
    if (args[0] === '--version') return { stdout: '1.5.19\n', stderr: '' };
    const err = new Error(`Command failed`);
    err.stderr = `Error: conversation "${ID_ALPHA}" not found\n`;
    throw err;
  },
  command: '/usr/bin/agy',
});
assert.equal(singleDeleteAlreadyGone.ok, true);
assert.equal(singleDeleteAlreadyGone.alreadyRemoved, true);

// Older `agy` version handled gracefully without throwing.
const singleDeleteUnsupported = await deleteSingleAntigravityConversation({
  sessionId: ID_ALPHA,
  execFile: async () => ({ stdout: '1.5.18\n', stderr: '' }),
  command: '/usr/bin/agy',
});
assert.equal(singleDeleteUnsupported.ok, false);
assert.equal(singleDeleteUnsupported.reason, 'unsupported-version');

// --- Warm session manager `disposeBySessionId` -------------------------------
const fakeChildren = [];
const manager = createAntigravitySessionManager({
  spawnProcess: () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      child.signalCode = 'SIGTERM';
      child.emit('close', 0, 'SIGTERM');
    };
    fakeChildren.push(child);
    return child;
  },
  terminateProcess: (child) => {
    child.kill();
  },
  trackShutdown: () => {},
  sessionCloseTimeoutMs: 20,
});
const leaseA = await manager.acquire({
  threadId: 'thread-a',
  cwd: '/tmp/ws-a',
  accessMode: 'full-access',
  commandArgs: ['agy', 'acp'],
});
leaseA.entry.initialized = { protocolVersion: 1 };
leaseA.entry.sessionId = ID_ALPHA;
await leaseA.release({ keepAlive: true });

const leaseB = await manager.acquire({
  threadId: 'thread-b',
  cwd: '/tmp/ws-b',
  accessMode: 'full-access',
  commandArgs: ['agy', 'acp'],
});
leaseB.entry.initialized = { protocolVersion: 1 };
leaseB.entry.sessionId = ID_BETA;
await leaseB.release({ keepAlive: true });

assert.equal(manager.snapshot().count, 2);
const disposedCount = await manager.disposeBySessionId(ID_ALPHA);
assert.equal(disposedCount, 1);
assert.deepEqual(
  manager.snapshot().threads.map((t) => t.sessionId),
  [ID_BETA],
  'disposeBySessionId evicts only the matching warm session'
);
await manager.disposeAll({ terminateBusy: true });

// --- Blocking #4: Cleanup reservation & in-progress close race regression ----
{
  let releasePendingKill;
  const raceEvents = [];
  const raceManager = createAntigravitySessionManager({
    spawnProcess: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.signalCode = null;
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        child.signalCode = 'SIGTERM';
        child.emit('close', 0, 'SIGTERM');
      };
      return child;
    },
    terminateProcess: async (child) => {
      raceEvents.push('terminate:start');
      await new Promise((resolve) => {
        releasePendingKill = () => {
          child.kill();
          raceEvents.push('terminate:done');
          resolve();
        };
      });
    },
    trackShutdown: () => {},
    sessionCloseTimeoutMs: 5,
  });

  const raceLease = await raceManager.acquire({
    threadId: 'thread-race',
    cwd: '/tmp/ws-race',
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp'],
  });
  raceLease.entry.initialized = { protocolVersion: 1 };
  raceLease.entry.sessionId = ID_ALPHA;
  await raceLease.release({ keepAlive: true });

  // Kick off an in-flight close (which immediately removes the entry from `sessions`
  // while `terminateProcess` is still pending), then immediately start cleanup.
  const closePromise = raceManager.disposeThread('thread-race');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(raceManager.snapshot().count, 0, 'entry already removed from sessions map while close is in flight');

  let cleanBodyStarted = false;
  const cleanupPromise = raceManager.withSessionCleanupReservation(ID_ALPHA, async () => {
    cleanBodyStarted = true;
    raceEvents.push('cleanup:run');
    // While cleanup is reserved, acquiring the same sessionId must be rejected!
    await assert.rejects(
      () =>
        raceManager.acquire({
          threadId: 'thread-new',
          cwd: '/tmp/ws-race',
          accessMode: 'full-access',
          commandArgs: ['agy', 'acp'],
          resumeSessionId: ID_ALPHA,
        }),
      (err) => err?.code === 'CLEANUP_RESERVED',
      'blocks new acquisitions while session cleanup is reserved'
    );
    return 'cleaned';
  });

  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(cleanBodyStarted, false, 'cleanup waits for in-progress close before running agy');
  assert.equal(raceManager.isSessionCleanupReserved(ID_ALPHA), true);

  releasePendingKill();
  const [cleanupResult] = await Promise.all([cleanupPromise, closePromise]);
  assert.equal(cleanupResult, 'cleaned');
  assert.equal(raceManager.isSessionCleanupReserved(ID_ALPHA), false, 'releases reservation after cleanup');
  assert.deepEqual(raceEvents, ['terminate:start', 'terminate:done', 'cleanup:run']);
}

// --- Shared-session guard helper (`collectAntigravityCleanupTargets`) --------
assert.equal(getLocalAntigravitySessionId({ agentSessionIds: { antigravity: ID_ALPHA } }), ID_ALPHA);
assert.equal(
  getLocalAntigravitySessionId({
    agentSessionIds: { antigravity: ID_ALPHA },
    remote: { machineId: 'm1', threadId: 'rt1' },
  }),
  null,
  'ignores remote mirror threads'
);
assert.equal(
  getLocalAntigravitySessionId({ importedFrom: { providerId: 'antigravity', sessionId: ID_BETA, importedAt: '' } }),
  ID_BETA
);
assert.equal(getLocalAntigravitySessionId({ agentSessionIds: { claude: 'claude-1' } }), null);

// Blocking #3: surviving thread protects BOTH active session ID AND importedFrom.sessionId!
const divergedSurviving = {
  agentSessionIds: { antigravity: ID_BETA },
  importedFrom: { providerId: 'antigravity', sessionId: ID_ALPHA, importedAt: '2026-11-01T00:00:00Z' },
};
assert.deepEqual(
  getProtectedAntigravitySessionIds(divergedSurviving).sort(),
  [ID_ALPHA, ID_BETA].sort(),
  'protects both active session id and importedFrom.sessionId on surviving thread'
);
assert.equal(
  getLocalAntigravitySessionId(divergedSurviving),
  ID_BETA,
  'deletion candidate selection remains separate from full protection set'
);

const importProtectedTargets = collectAntigravityCleanupTargets(
  [{ agentSessionIds: { antigravity: ID_ALPHA } }],
  [divergedSurviving]
);
assert.deepEqual(importProtectedTargets.cleanableSessionIds, [], 'never deletes a surviving thread import source');
assert.deepEqual(importProtectedTargets.skippedSharedSessionIds, [ID_ALPHA]);
assert.deepEqual(
  importProtectedTargets.remainingAntigravitySessionIds.sort(),
  [ID_ALPHA, ID_BETA].sort()
);

const targets = collectAntigravityCleanupTargets(
  [
    { agentSessionIds: { antigravity: ID_ALPHA } },
    { agentSessionIds: { antigravity: ID_BETA } },
    { agentSessionIds: { claude: 'claude-1' } },
  ],
  [
    { agentSessionIds: { antigravity: ID_BETA } }, // forked thread still references ID_BETA!
  ]
);
assert.deepEqual(targets.cleanableSessionIds, [ID_ALPHA]);
assert.deepEqual(targets.skippedSharedSessionIds, [ID_BETA]);
assert.deepEqual(targets.remainingAntigravitySessionIds, [ID_BETA]);

// --- Disk-usage threshold evaluation & byte formatting -----------------------
assert.equal(formatStorageBytes(0), '0 B');
assert.equal(formatStorageBytes(-10), '0 B');
assert.equal(formatStorageBytes(null), '0 B');
assert.equal(formatStorageBytes(512), '512 B');
assert.equal(formatStorageBytes(500 * 1024 * 1024), '500 MB');
assert.equal(formatStorageBytes(1024 ** 3), '1 GB');
assert.equal(formatStorageBytes(Math.round(1.5 * 1024 ** 3)), '1.5 GB');
assert.equal(formatEditableStorageThreshold(1500 * 1024 ** 2), '1500 MB', 'preserves lossless MB threshold');
assert.equal(formatEditableStorageThreshold(Math.round(1.255 * 1024 ** 3)), '1.255 GB', 'preserves lossless GB threshold');

assert.equal(thresholdPresetValueForBytes(null), 'off');
assert.equal(thresholdPresetValueForBytes(0), 'off');
assert.equal(thresholdPresetValueForBytes(1024 ** 3), '1gb');
assert.equal(thresholdPresetValueForBytes(750 * 1024 * 1024), 'custom');
assert.ok(ANTIGRAVITY_STORAGE_THRESHOLD_PRESETS.some((p) => p.value === 'off' && p.bytes === null));

assert.deepEqual(parseStorageThresholdInput(''), { ok: true, bytes: null });
assert.deepEqual(parseStorageThresholdInput('750 MB'), { ok: true, bytes: 750 * 1024 * 1024 });
assert.deepEqual(parseStorageThresholdInput('1.5 GB'), { ok: true, bytes: Math.round(1.5 * 1024 ** 3) });
assert.equal(parseStorageThresholdInput('5 MB').ok, false, 'rejects tiny custom threshold');
assert.equal(parseStorageThresholdInput('invalid').ok, false);

const okStatus1GB = {
  ok: true,
  supported: true,
  version: '1.5.19',
  totalCount: 10,
  totalBytes: 1024 ** 3,
  totalSizeLabel: '1.0 GB',
  shownCount: 5,
  conversations: [],
};
// Disabled/null threshold never warns.
assert.equal(evaluateStorageThreshold(okStatus1GB, null).exceeded, false);
assert.equal(evaluateStorageThreshold(okStatus1GB, undefined).exceeded, false);
assert.equal(evaluateStorageThreshold(okStatus1GB, 0).exceeded, false);
// Error or missing status never triggers false warnings.
assert.equal(evaluateStorageThreshold(null, 500 * 1024 * 1024).exceeded, false);
assert.equal(
  evaluateStorageThreshold({ ok: false, supported: false, reason: 'error', error: 'timeout' }, 500 * 1024 * 1024)
    .exceeded,
  false
);
// Boundary checks: below, equal, above.
assert.equal(evaluateStorageThreshold(okStatus1GB, 2 * 1024 ** 3).exceeded, false);
assert.equal(evaluateStorageThreshold(okStatus1GB, 1024 ** 3).exceeded, false);
const above = evaluateStorageThreshold(okStatus1GB, 1024 ** 3 - 1);
assert.equal(above.exceeded, true);
assert.equal(above.overByBytes, 1);
assert.equal(above.totalLabel, '1.0 GB');

console.log('antigravity session files tests: ok');
