// Antigravity session files & `agy conversations list`/`clean`/`compact` unit tests.
//   node --no-warnings scripts/test-antigravity-session-files.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANTIGRAVITY_COMPACT_MIN_VERSION,
  buildConversationsCleanArgs,
  buildConversationsCompactArgs,
  buildConversationsListArgs,
  buildSingleConversationCleanArgs,
  buildSingleConversationCleanDryRunArgs,
  cleanAntigravityConversations,
  compactAntigravityConversations,
  createAntigravityCleanupController,
  createAntigravityCompactController,
  deleteSingleAntigravityConversation,
  isAntigravityVersionAtLeast,
  listAntigravityConversations,
  parseConversationsCleanOutput,
  parseConversationsCompactOutput,
  parseConversationsDeleteBackupsOutput,
  parseConversationsListOutput,
  parseConversationsUndoOutput,
  parseHumanBytes,
  removeAntigravitySessionFiles,
  sweepOrphanAntigravityTempSessions,
} from '../src/main/antigravity-session-files.js';
import {
  ANTIGRAVITY_STORAGE_THRESHOLD_PRESETS,
  collectAntigravityCleanupTargets,
  evaluateStorageThreshold,
  formatAntigravityCompactFailure,
  formatEditableStorageThreshold,
  formatStorageBytes,
  getLocalAntigravitySessionId,
  getProtectedAntigravitySessionIds,
  parseStorageThresholdInput,
  supportsAntigravityCompact,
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
assert.equal(emptyList.backupCount, 0);
assert.equal(emptyList.backupBytes, 0);
assert.equal(emptyList.combinedBytes, 0);
assert.deepEqual(emptyList.conversations, []);

// agy 1.5.20 pre-compact backup summary (normal list + empty-with-backups)
const sampleList1520 = `${sampleListStdout}180 pre-compact backup(s) use 1.07 GB in /home/example/.gemini/antigravity-cli/conversations_precompact.\n`;
const parsedList1520 = parseConversationsListOutput(sampleList1520);
assert.equal(parsedList1520.totalCount, 12);
assert.equal(parsedList1520.backupCount, 180);
assert.equal(parsedList1520.backupBytes, Math.round(1.07 * 1024 ** 3));

const emptyWithBackups = parseConversationsListOutput(
  'No saved conversations found.\n5 pre-compact backup(s) use 42.5 MB in /home/example/.gemini/antigravity-cli/conversations_precompact.\n'
);
assert.equal(emptyWithBackups.totalCount, 0);
assert.equal(emptyWithBackups.totalBytes, 0);
assert.equal(emptyWithBackups.backupCount, 5);
assert.equal(emptyWithBackups.backupBytes, Math.round(42.5 * 1024 * 1024));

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
assert.equal(above.savedBytes, 1024 ** 3);
assert.equal(above.backupBytes, 0);

// --- agy 1.5.20 backup tracking in list output & threshold evaluation --------
{
  const listWithBackupsStdout = `Saved conversations: 2 (total 600.0 MB)

ID                                    SIZE      MODIFIED          STATUS  TITLE
${ID_ALPHA}  400.0 MB  2026-11-28 17:01  idle    Sample alpha
${ID_BETA}  200.0 MB  2026-11-29 09:30  idle    Sample beta

2 pre-compact backup(s) use 500.0 MB in /tmp/fake-home/.gemini/antigravity-cli/conversations_precompact.
Undo:           agy conversations compact --undo <id>
Delete backups: agy conversations compact --delete-backups
`;
  const parsedWithBackups = parseConversationsListOutput(listWithBackupsStdout);
  assert.equal(parsedWithBackups.totalCount, 2);
  assert.equal(parsedWithBackups.totalBytes, Math.round(600 * 1024 * 1024));
  assert.equal(parsedWithBackups.totalSizeLabel, '600.0 MB');
  assert.equal(parsedWithBackups.backupCount, 2);
  assert.equal(parsedWithBackups.backupBytes, Math.round(500 * 1024 * 1024));
  assert.equal(parsedWithBackups.backupSizeLabel, '500.0 MB');
  assert.equal(
    parsedWithBackups.backupDir,
    '/tmp/fake-home/.gemini/antigravity-cli/conversations_precompact'
  );
  assert.equal(parsedWithBackups.combinedBytes, Math.round(1100 * 1024 * 1024));
  assert.equal(parsedWithBackups.conversations.length, 2, 'does not confuse backup hints with conversation rows');

  // Pre-1.5.20 list output has zero backup usage and combinedBytes === totalBytes.
  assert.equal(parsedList.backupCount, 0);
  assert.equal(parsedList.backupBytes, 0);
  assert.equal(parsedList.backupSizeLabel, '0 B');
  assert.equal(parsedList.backupDir, null);
  assert.equal(parsedList.combinedBytes, parsedList.totalBytes);

  // `No saved conversations found.` (1.5.20 wording) with and without backups.
  const emptyFoundNoBackups = parseConversationsListOutput('No saved conversations found.\n');
  assert.equal(emptyFoundNoBackups.totalCount, 0);
  assert.equal(emptyFoundNoBackups.backupCount, 0);
  assert.equal(emptyFoundNoBackups.combinedBytes, 0);

  const emptySavedOnlyBackups = parseConversationsListOutput(`No saved conversations found.

1 pre-compact backup(s) use 6.0 MB in /tmp/fake-home/.gemini/antigravity-cli/conversations_precompact.
Undo:           agy conversations compact --undo <id>
Delete backups: agy conversations compact --delete-backups
`);
  assert.equal(emptySavedOnlyBackups.totalCount, 0);
  assert.equal(emptySavedOnlyBackups.totalBytes, 0);
  assert.equal(emptySavedOnlyBackups.backupCount, 1);
  assert.equal(emptySavedOnlyBackups.backupBytes, Math.round(6 * 1024 * 1024));
  assert.equal(emptySavedOnlyBackups.backupSizeLabel, '6.0 MB');
  assert.equal(emptySavedOnlyBackups.combinedBytes, Math.round(6 * 1024 * 1024));

  // Threshold evaluation accounts for saved + backup bytes together.
  const statusWithBackups = {
    ok: true,
    supported: true,
    version: '1.5.20',
    supportsCompact: true,
    ...parsedWithBackups,
  };
  const eval1GB = evaluateStorageThreshold(statusWithBackups, 1024 ** 3);
  assert.equal(eval1GB.exceeded, true, '600 MB saved + 500 MB backups exceeds 1 GB threshold');
  assert.equal(eval1GB.savedBytes, Math.round(600 * 1024 * 1024));
  assert.equal(eval1GB.backupBytes, Math.round(500 * 1024 * 1024));
  assert.equal(eval1GB.totalBytes, Math.round(1100 * 1024 * 1024));
  assert.equal(eval1GB.savedLabel, '600.0 MB');
  assert.equal(eval1GB.backupLabel, '500.0 MB');
  assert.equal(eval1GB.totalLabel, formatStorageBytes(Math.round(1100 * 1024 * 1024)));

  // Backups alone exceeding threshold (0 saved conversations).
  const onlyBackupsStatus = {
    ok: true,
    supported: true,
    version: '1.5.20',
    supportsCompact: true,
    ...emptySavedOnlyBackups,
  };
  const eval5MB = evaluateStorageThreshold(onlyBackupsStatus, 5 * 1024 * 1024);
  assert.equal(eval5MB.exceeded, true, 'backups alone trigger threshold when over limit');
  assert.equal(eval5MB.totalBytes, Math.round(6 * 1024 * 1024));

  // Version gating helper `supportsAntigravityCompact`.
  assert.equal(supportsAntigravityCompact({ ok: true, version: '1.5.20' }), true);
  assert.equal(supportsAntigravityCompact({ ok: true, version: '1.6.0' }), true);
  assert.equal(supportsAntigravityCompact({ ok: true, version: '1.5.19' }), false);
  assert.equal(supportsAntigravityCompact({ ok: true, version: '1.5.18' }), false);
  assert.equal(supportsAntigravityCompact({ ok: true, version: null }), false);
  assert.equal(supportsAntigravityCompact({ ok: true, version: '1.5.19', supportsCompact: true }), true);
  assert.equal(supportsAntigravityCompact({ ok: true, version: '1.5.20', supportsCompact: false }), false);
  assert.equal(supportsAntigravityCompact({ ok: false, version: '1.5.20' }), false);
  assert.equal(supportsAntigravityCompact(null), false);
}

// --- agy 1.5.20 compact argv builders & argument injection protection --------
{
  assert.equal(ANTIGRAVITY_COMPACT_MIN_VERSION, '1.5.20');
  assert.deepEqual(buildConversationsCompactArgs(), ['conversations', 'compact', '--dry-run']);
  assert.deepEqual(buildConversationsCompactArgs({ mode: 'compact', dryRun: false }), [
    'conversations',
    'compact',
    '--yes',
  ]);
  assert.deepEqual(
    buildConversationsCompactArgs({ mode: 'compact', dryRun: false, ids: [ID_ALPHA, ID_ALPHA, ID_BETA] }),
    ['conversations', 'compact', '--yes', '--', ID_ALPHA, ID_BETA]
  );
  assert.deepEqual(
    buildConversationsCompactArgs({ mode: 'undo', dryRun: true, ids: [ID_ALPHA] }),
    ['conversations', 'compact', '--undo', '--dry-run', '--', ID_ALPHA]
  );
  assert.deepEqual(
    buildConversationsCompactArgs({ mode: 'undo', dryRun: false, ids: [ID_ALPHA] }),
    ['conversations', 'compact', '--undo', '--yes', '--', ID_ALPHA]
  );
  assert.deepEqual(buildConversationsCompactArgs({ mode: 'delete-backups', dryRun: true }), [
    'conversations',
    'compact',
    '--delete-backups',
    '--dry-run',
  ]);
  assert.deepEqual(
    buildConversationsCompactArgs({ mode: 'delete-backups', dryRun: false, ids: [ID_BETA] }),
    ['conversations', 'compact', '--delete-backups', '--yes', '--', ID_BETA]
  );

  // Validation & flag-injection rejections.
  assert.throws(() => buildConversationsCompactArgs({ mode: 'nuke' }), /Invalid compact mode/);
  assert.throws(() => buildConversationsCompactArgs({ mode: 'undo', dryRun: true }), /at least one conversation ID/);
  assert.throws(() => buildConversationsCompactArgs({ mode: 'undo', dryRun: false, ids: [] }), /at least one conversation ID/);
  assert.throws(() => buildConversationsCompactArgs({ ids: 'not-an-array' }), /Invalid ids/);
  assert.throws(() => buildConversationsCompactArgs({ ids: ['--delete-backups'] }), /Invalid conversation id/);
  assert.throws(() => buildConversationsCompactArgs({ ids: ['-y'] }), /Invalid conversation id/);
  assert.throws(() => buildConversationsCompactArgs({ ids: ['../evil'] }), /Invalid conversation id/);
  assert.throws(() => buildConversationsCompactArgs({ ids: ['id with space'] }), /Invalid conversation id/);
  assert.throws(() => buildConversationsCompactArgs({ ids: ['11111111…'] }), /Invalid conversation id/);
  assert.throws(() => buildConversationsCompactArgs({ ids: ['11111111...'] }), /Invalid conversation id/);
}

// --- agy 1.5.20 compact / undo / delete-backups output parsers ---------------
{
  const compactDryRunStdout = `Matched 2 conversation(s) to compact (58.0 MB on disk):
  ID                                    SIZE     MODIFIED    TITLE
  ${ID_ALPHA}  47.5 MB  2026-11-28  Sample Alpha Title
  ${ID_BETA}  10.5 MB  2026-11-29  (untitled)
Skipping 1 conversation(s) modified in the last 10m0s.
Originals are kept as backups in /tmp/fake/.gemini/antigravity-cli/conversations_precompact until you delete them.

Dry run only; no changes made.
`;
  const parsedCompactDry = parseConversationsCompactOutput(compactDryRunStdout, { dryRun: true });
  assert.equal(parsedCompactDry.mode, 'compact');
  assert.equal(parsedCompactDry.dryRun, true);
  assert.equal(parsedCompactDry.totalMatched, 2);
  assert.equal(parsedCompactDry.totalSizeLabel, '58.0 MB');
  assert.equal(parsedCompactDry.totalBytes, Math.round(58 * 1024 * 1024));
  assert.equal(parsedCompactDry.skippedRecentCount, 1);
  assert.equal(parsedCompactDry.skippedRecentWindow, '10m0s');
  assert.equal(
    parsedCompactDry.backupDir,
    '/tmp/fake/.gemini/antigravity-cli/conversations_precompact'
  );
  assert.equal(parsedCompactDry.unparsedRowCount, 0);
  assert.equal(parsedCompactDry.items.length, 2);
  assert.deepEqual(parsedCompactDry.items[0], {
    id: ID_ALPHA,
    sizeLabel: '47.5 MB',
    sizeBytes: Math.round(47.5 * 1024 * 1024),
    modifiedAt: '2026-11-28',
    title: 'Sample Alpha Title',
  });

  const compactNoneWithSkip = parseConversationsCompactOutput(
    'No conversations to compact.\nSkipping 2 conversation(s) modified in the last 10m0s.\n',
    { dryRun: true }
  );
  assert.equal(compactNoneWithSkip.totalMatched, 0);
  assert.equal(compactNoneWithSkip.skippedRecentCount, 2);
  assert.equal(compactNoneWithSkip.skippedRecentWindow, '10m0s');
  assert.deepEqual(compactNoneWithSkip.items, []);

  const compactYesStdout = `Matched 1 conversation(s) to compact (10.1 MB on disk):
  ID                                    SIZE     MODIFIED    TITLE
  ${ID_ALPHA}  10.1 MB  2026-11-28  (untitled)
Originals are kept as backups in /tmp/fake/.gemini/antigravity-cli/conversations_precompact until you delete them.
  ${ID_ALPHA}  10.1 MB -> 9.6 MB
Compacted 1 conversation(s): 10.1 MB -> 9.6 MB; the 10.1 MB of originals stay in backups.
Undo:           agy conversations compact --undo <id>
Delete backups: agy conversations compact --delete-backups
`;
  const parsedCompactYes = parseConversationsCompactOutput(compactYesStdout, { dryRun: false });
  assert.equal(parsedCompactYes.dryRun, false);
  assert.equal(parsedCompactYes.compactedCount, 1);
  assert.equal(parsedCompactYes.beforeSizeLabel, '10.1 MB');
  assert.equal(parsedCompactYes.afterSizeLabel, '9.6 MB');
  assert.equal(
    parsedCompactYes.savedBytes,
    Math.round(10.1 * 1024 * 1024) - Math.round(9.6 * 1024 * 1024)
  );
  assert.equal(parsedCompactYes.items[0].beforeSizeLabel, '10.1 MB');
  assert.equal(parsedCompactYes.items[0].afterSizeLabel, '9.6 MB');
  assert.deepEqual(parsedCompactYes.failedItems, []);

  const compactPartialFailStdout = `Matched 2 conversation(s) to compact (22.1 MB on disk):
  ID                                    SIZE     MODIFIED    TITLE
  ${ID_ALPHA}  10.1 MB  2026-11-28  Alpha
  ${ID_BETA}  12.0 MB  2026-11-28  Beta
Originals are kept as backups in /tmp/fake/conversations_precompact until you delete them.
  ${ID_ALPHA}  10.1 MB -> 9.6 MB
  ${ID_BETA}  failed: unsupported trajectory schema version 0
Compacted 1 conversation(s): 10.1 MB -> 9.6 MB; the 10.1 MB of originals stay in backups.
`;
  const parsedPartial = parseConversationsCompactOutput(compactPartialFailStdout, { dryRun: false });
  assert.equal(parsedPartial.compactedCount, 1);
  assert.deepEqual(parsedPartial.failedItems, [
    { id: ID_BETA, error: 'unsupported trajectory schema version 0' },
  ]);

  assert.throws(
    () => parseConversationsCompactOutput('unrecognized garbage\n', { dryRun: true }),
    /Unrecognized output/
  );

  // Delete-backups parser
  const delBackupsDry = parseConversationsDeleteBackupsOutput(
    `  ${ID_ALPHA}  6.0 MB\n  ${ID_BETA}  10.1 MB\n\nDry run only; no changes made.\n`,
    { dryRun: true }
  );
  assert.equal(delBackupsDry.mode, 'delete-backups');
  assert.equal(delBackupsDry.totalMatched, 2);
  assert.equal(delBackupsDry.items.length, 2);
  assert.equal(
    delBackupsDry.totalBytes,
    Math.round(6 * 1024 * 1024) + Math.round(10.1 * 1024 * 1024)
  );

  const delBackupsEmpty = parseConversationsDeleteBackupsOutput('No pre-compact backups found.\n', { dryRun: true });
  assert.equal(delBackupsEmpty.totalMatched, 0);
  assert.deepEqual(delBackupsEmpty.items, []);

  const delBackupsYes = parseConversationsDeleteBackupsOutput(
    `  ${ID_ALPHA}  6.0 MB\nDeleted 1 backup(s), freed 6.0 MB.\n`,
    { dryRun: false }
  );
  assert.equal(delBackupsYes.deletedCount, 1);
  assert.equal(delBackupsYes.freedSizeLabel, '6.0 MB');
  assert.equal(delBackupsYes.freedBytes, Math.round(6 * 1024 * 1024));
  assert.throws(
    () => parseConversationsDeleteBackupsOutput('weird text\n', { dryRun: true }),
    /Unrecognized output/
  );

  // Undo parser
  const undoDry = parseConversationsUndoOutput(
    `  ${ID_ALPHA}  10.1 MB\n\nDry run only; no changes made.\n`,
    { dryRun: true }
  );
  assert.equal(undoDry.mode, 'undo');
  assert.equal(undoDry.totalMatched, 1);
  assert.equal(undoDry.items[0].id, ID_ALPHA);
  assert.equal(undoDry.totalBytes, Math.round(10.1 * 1024 * 1024));

  const undoYes = parseConversationsUndoOutput(
    `  ${ID_ALPHA}  10.1 MB\nRestored 1 conversation(s).\n`,
    { dryRun: false }
  );
  assert.equal(undoYes.restoredCount, 1);
  assert.equal(undoYes.totalMatched, 1);
  assert.throws(
    () => parseConversationsUndoOutput('weird text\n', { dryRun: true }),
    /Unrecognized output/
  );
}

// --- compactAntigravityConversations CLI wrapper & version gating ------------
{
  // Pre-1.5.20 (1.5.19): list succeeds with supportsCompact: false, compact is gated off.
  const pre20Calls = [];
  const mockExec1519 = async (_cmd, args) => {
    pre20Calls.push(args);
    if (args[0] === '--version') return { stdout: '1.5.19\n', stderr: '' };
    if (args[1] === 'list') return { stdout: sampleListStdout, stderr: '' };
    throw new Error('compact should never be invoked on agy < 1.5.20');
  };
  const list1519 = await listAntigravityConversations({ execFile: mockExec1519, command: '/usr/bin/agy' });
  assert.equal(list1519.ok, true);
  assert.equal(list1519.supportsCompact, false);

  const compact1519 = await compactAntigravityConversations({
    mode: 'compact',
    dryRun: true,
    execFile: mockExec1519,
    command: '/usr/bin/agy',
  });
  assert.equal(compact1519.ok, false);
  assert.equal(compact1519.supported, false);
  assert.equal(compact1519.reason, 'unsupported-version');
  assert.equal(compact1519.version, '1.5.19');
  assert.equal(
    pre20Calls.some((args) => args[1] === 'compact'),
    false,
    'never spawns `agy conversations compact` on < 1.5.20'
  );

  // 1.5.20: list reports supportsCompact: true and compact/undo/delete-backups work.
  const calls1520 = [];
  const mockExec1520 = async (_cmd, args) => {
    calls1520.push(args);
    if (args[0] === '--version') return { stdout: '1.5.20\n', stderr: '' };
    if (args[1] === 'list') return { stdout: sampleListStdout, stderr: '' };
    if (args[1] === 'compact' && args.includes('--delete-backups') && args.includes('--dry-run')) {
      return { stdout: `  ${ID_ALPHA}  6.0 MB\n\nDry run only; no changes made.\n`, stderr: '' };
    }
    if (args[1] === 'compact' && args.includes('--delete-backups') && args.includes('--yes')) {
      return { stdout: `  ${ID_ALPHA}  6.0 MB\nDeleted 1 backup(s), freed 6.0 MB.\n`, stderr: '' };
    }
    if (args[1] === 'compact' && args.includes('--undo') && args.includes('--yes')) {
      return { stdout: `  ${ID_ALPHA}  10.1 MB\nRestored 1 conversation(s).\n`, stderr: '' };
    }
    if (args[1] === 'compact' && args.includes('--yes')) {
      const err = new Error('exit 1');
      err.stdout = `Matched 1 conversation(s) to compact (12.0 MB on disk):\n  ID  SIZE  MODIFIED  TITLE\n  ${ID_BETA}  12.0 MB  2026-11-28  (untitled)\n  ${ID_BETA}  failed: unsupported trajectory schema version 0\nCompacted 0 conversation(s).\n`;
      err.stderr = 'Error: 1 conversation(s) failed\n';
      throw err;
    }
    throw new Error(`unexpected args: ${args.join(' ')}`);
  };

  const list1520 = await listAntigravityConversations({ execFile: mockExec1520, command: '/usr/bin/agy' });
  assert.equal(list1520.ok, true);
  assert.equal(list1520.supportsCompact, true);

  const delDryRes = await compactAntigravityConversations({
    mode: 'delete-backups',
    dryRun: true,
    execFile: mockExec1520,
    command: '/usr/bin/agy',
  });
  assert.equal(delDryRes.ok, true);
  assert.equal(delDryRes.totalMatched, 1);

  const undoYesRes = await compactAntigravityConversations({
    mode: 'undo',
    dryRun: false,
    ids: [ID_ALPHA],
    execFile: mockExec1520,
    command: '/usr/bin/agy',
  });
  assert.equal(undoYesRes.ok, true);
  assert.equal(undoYesRes.restoredCount, 1);

  const failedCompactRes = await compactAntigravityConversations({
    mode: 'compact',
    dryRun: false,
    ids: [ID_BETA],
    execFile: mockExec1520,
    command: '/usr/bin/agy',
  });
  assert.equal(failedCompactRes.ok, false);
  assert.equal(failedCompactRes.reason, 'error');
  assert.equal(failedCompactRes.compactedCount, 0);
  assert.equal(failedCompactRes.failedItems?.length, 1);
  assert.match(failedCompactRes.error, /unsupported trajectory schema version 0/);
}

// --- createAntigravityCompactController (preview tokens, mismatch, lock) -----
{
  let nowMs = 2_000_000;
  const ctlCalls = [];
  const reservationCalls = [];
  let extraVerifyId = null;
  let simulateBusySession = false;

  // Track lock serialization so overlapping calls are detected.
  let activeMutations = 0;
  let maxConcurrentMutations = 0;
  let lockQueue = Promise.resolve();
  const withMutationLock = (fn) => {
    const run = lockQueue.then(async () => {
      activeMutations += 1;
      maxConcurrentMutations = Math.max(maxConcurrentMutations, activeMutations);
      try {
        return await fn();
      } finally {
        activeMutations -= 1;
      }
    });
    lockQueue = run.then(() => undefined, () => undefined);
    return run;
  };

  const compactCtl = createAntigravityCompactController({
    nowFn: () => nowMs,
    previewTtlMs: 60_000,
    withMutationLock,
    withSessionReservation: async (ids, fn) => {
      reservationCalls.push(ids);
      if (simulateBusySession) {
        const err = new Error('Turn is running in this conversation.');
        err.code = 'SESSION_ACTIVE';
        throw err;
      }
      return await fn();
    },
    compactFn: async (opts) => {
      ctlCalls.push(opts);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const baseItems = (opts.ids && opts.ids.length > 0 ? opts.ids : [ID_ALPHA, ID_BETA]).map((id) => ({
        id,
        sizeLabel: '10.0 MB',
        sizeBytes: 10 * 1024 * 1024,
        modifiedAt: '2026-11-28',
        title: `Conv ${id.slice(0, 4)}`,
      }));
      if (opts.dryRun && extraVerifyId) {
        baseItems.push({
          id: extraVerifyId,
          sizeLabel: '5.0 MB',
          sizeBytes: 5 * 1024 * 1024,
        });
      }
      return {
        ok: true,
        supported: true,
        version: '1.5.20',
        mode: opts.mode,
        dryRun: Boolean(opts.dryRun),
        totalMatched: baseItems.length,
        totalBytes: baseItems.reduce((sum, item) => sum + item.sizeBytes, 0),
        totalSizeLabel: `${baseItems.length * 10}.0 MB`,
        items: baseItems,
        unparsedRowCount: 0,
        ...(opts.dryRun
          ? {}
          : opts.mode === 'compact'
            ? { compactedCount: baseItems.length, savedBytes: 1024 * 1024, savedSizeLabel: '1 MB' }
            : opts.mode === 'undo'
              ? { restoredCount: baseItems.length }
              : { deletedCount: baseItems.length, freedBytes: baseItems.length * 10 * 1024 * 1024, freedSizeLabel: '20.0 MB' }),
      };
    },
  });

  // Invalid mode or missing undo IDs rejected.
  assert.equal((await compactCtl.handleCompact({ mode: 'bogus', dryRun: true })).reason, 'invalid-args');
  assert.equal((await compactCtl.handleCompact({ mode: 'undo', dryRun: true })).reason, 'invalid-args');

  // Missing token rejected.
  assert.equal((await compactCtl.handleCompact({ mode: 'compact', dryRun: false })).reason, 'preview-expired');
  assert.equal((await compactCtl.handleCompact({ mode: 'delete-backups', dryRun: false })).reason, 'preview-expired');
  assert.equal((await compactCtl.handleCompact({ mode: 'undo', dryRun: false })).reason, 'preview-expired');

  // Preview compact mints token; cross-mode usage is rejected with `preview-mismatch`.
  const compactPreview = await compactCtl.handleCompact({ mode: 'compact', dryRun: true });
  assert.equal(compactPreview.ok, true);
  assert.ok(typeof compactPreview.previewToken === 'string');

  const wrongMode = await compactCtl.handleCompact({
    mode: 'delete-backups',
    dryRun: false,
    previewToken: compactPreview.previewToken,
  });
  assert.equal(wrongMode.ok, false);
  assert.equal(wrongMode.reason, 'preview-mismatch');

  // Token still valid for its own mode; runs re-verify + mutation under session reservation.
  ctlCalls.length = 0;
  reservationCalls.length = 0;
  const compactExec = await compactCtl.handleCompact({
    mode: 'compact',
    dryRun: false,
    previewToken: compactPreview.previewToken,
  });
  assert.equal(compactExec.ok, true);
  assert.equal(compactExec.compactedCount, 2);
  assert.deepEqual(ctlCalls[0], { mode: 'compact', dryRun: true, ids: [ID_ALPHA, ID_BETA] });
  assert.deepEqual(ctlCalls[1], { mode: 'compact', dryRun: false, ids: [ID_ALPHA, ID_BETA] });
  assert.deepEqual(reservationCalls, [[ID_ALPHA, ID_BETA]], 'reserves sessions for compact');

  // Replay rejected.
  const compactReplay = await compactCtl.handleCompact({
    mode: 'compact',
    dryRun: false,
    previewToken: compactPreview.previewToken,
  });
  assert.equal(compactReplay.ok, false);
  assert.equal(compactReplay.reason, 'preview-expired');

  // Expired token rejected.
  const delPreview = await compactCtl.handleCompact({ mode: 'delete-backups', dryRun: true });
  nowMs += 60_001;
  const delExpired = await compactCtl.handleCompact({
    mode: 'delete-backups',
    dryRun: false,
    previewToken: delPreview.previewToken,
  });
  assert.equal(delExpired.ok, false);
  assert.equal(delExpired.reason, 'preview-expired');

  // Stale preview (unexpected extra ID on verify) aborts with preview-stale.
  const undoPreviewStale = await compactCtl.handleCompact({ mode: 'undo', dryRun: true, ids: [ID_ALPHA] });
  extraVerifyId = ID_SUB_2;
  const undoStaleRes = await compactCtl.handleCompact({
    mode: 'undo',
    dryRun: false,
    previewToken: undoPreviewStale.previewToken,
  });
  extraVerifyId = null;
  assert.equal(undoStaleRes.ok, false);
  assert.equal(undoStaleRes.reason, 'preview-stale');

  // Active/busy session reservation error maps to `session-active`.
  const undoPreviewBusy = await compactCtl.handleCompact({ mode: 'undo', dryRun: true, ids: [ID_ALPHA] });
  simulateBusySession = true;
  const undoBusyRes = await compactCtl.handleCompact({
    mode: 'undo',
    dryRun: false,
    previewToken: undoPreviewBusy.previewToken,
  });
  simulateBusySession = false;
  assert.equal(undoBusyRes.ok, false);
  assert.equal(undoBusyRes.reason, 'session-active');

  // Concurrent delete-backups + undo mutations serialize cleanly via withMutationLock:
  // delete-backups does NOT require session reservation, and its mutation invalidates
  // the queued undo preview minted before it (`preview-stale`). A fresh undo preview
  // after delete-backups then succeeds and reserves its target session.
  reservationCalls.length = 0;
  const pDel = await compactCtl.handleCompact({ mode: 'delete-backups', dryRun: true });
  const pUndoStaleByMutation = await compactCtl.handleCompact({ mode: 'undo', dryRun: true, ids: [ID_ALPHA] });
  const [rDel, rUndoQueued] = await Promise.all([
    compactCtl.handleCompact({ mode: 'delete-backups', dryRun: false, previewToken: pDel.previewToken }),
    compactCtl.handleCompact({ mode: 'undo', dryRun: false, previewToken: pUndoStaleByMutation.previewToken }),
  ]);
  assert.equal(rDel.ok, true);
  assert.equal(rUndoQueued.ok, false);
  assert.equal(rUndoQueued.reason, 'preview-stale', 'queued token minted before intervening mutation aborts as stale');
  assert.equal(maxConcurrentMutations, 1, 'mutations never overlap concurrently');
  assert.deepEqual(reservationCalls, [], 'delete-backups does not reserve sessions');

  const pUndoFresh = await compactCtl.handleCompact({ mode: 'undo', dryRun: true, ids: [ID_ALPHA] });
  const rUndoFresh = await compactCtl.handleCompact({
    mode: 'undo',
    dryRun: false,
    previewToken: pUndoFresh.previewToken,
  });
  assert.equal(rUndoFresh.ok, true);
  assert.deepEqual(reservationCalls, [[ID_ALPHA]], 'reserves sessions for undo');

  // Abbreviated ID in dry-run output refuses to mint a token.
  const badIdCtl = createAntigravityCompactController({
    compactFn: async () => ({
      ok: true,
      supported: true,
      version: '1.5.20',
      mode: 'compact',
      dryRun: true,
      totalMatched: 1,
      totalBytes: 100,
      totalSizeLabel: '100 B',
      items: [{ id: '11111111…', sizeLabel: '100 B', sizeBytes: 100 }],
      unparsedRowCount: 0,
    }),
  });
  const badIdRes = await badIdCtl.handleCompact({ mode: 'compact', dryRun: true });
  assert.equal(badIdRes.ok, false);
  assert.equal(badIdRes.reason, 'parse-error');
}

// --- Review Blocking #1: Batch reservation race & 1,500+ target iterative scale ---
{
  const makeFakeChild = () => {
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
  };

  // (a1) Warm idle sessions A and B: while A is closing slowly, attempting to
  // resume B must be rejected with CLEANUP_RESERVED because both A and B were
  // reserved atomically before awaiting any teardown.
  let releaseKillA = null;
  const killedThreads = [];
  const batchMgr = createAntigravitySessionManager({
    spawnProcess: makeFakeChild,
    terminateProcess: async (child, threadId) => {
      if (threadId === 'thread-a') {
        await new Promise((resolve) => {
          releaseKillA = () => {
            killedThreads.push(threadId);
            child.kill();
            resolve();
          };
        });
        return;
      }
      killedThreads.push(threadId);
      child.kill();
    },
    trackShutdown: () => {},
    sessionCloseTimeoutMs: 5,
  });

  const leaseA = await batchMgr.acquire({
    threadId: 'thread-a',
    cwd: '/tmp/ws-a',
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp'],
  });
  leaseA.entry.initialized = { protocolVersion: 1 };
  leaseA.entry.sessionId = ID_ALPHA;
  await leaseA.release({ keepAlive: true });

  const leaseB = await batchMgr.acquire({
    threadId: 'thread-b',
    cwd: '/tmp/ws-b',
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp'],
  });
  leaseB.entry.initialized = { protocolVersion: 1 };
  leaseB.entry.sessionId = ID_BETA;
  await leaseB.release({ keepAlive: true });

  let mutationRan = false;
  const batchPromise = batchMgr.reserveSessionsForStorageMutation([ID_ALPHA, ID_BETA], async () => {
    mutationRan = true;
    return 'done';
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(mutationRan, false, 'waits for slow teardown of A');
  assert.equal(batchMgr.isSessionCleanupReserved(ID_ALPHA), true);
  assert.equal(batchMgr.isSessionCleanupReserved(ID_BETA), true);

  // Attempting to resume B while A is closing MUST fail with CLEANUP_RESERVED.
  await assert.rejects(
    () =>
      batchMgr.acquire({
        threadId: 'thread-b',
        cwd: '/tmp/ws-b',
        accessMode: 'full-access',
        commandArgs: ['agy', 'acp'],
        resumeSessionId: ID_BETA,
      }),
    (err) => err?.code === 'CLEANUP_RESERVED',
    'blocks resuming B while A is tearing down'
  );

  releaseKillA();
  assert.equal(await batchPromise, 'done');
  assert.equal(batchMgr.isSessionCleanupReserved(ID_ALPHA), false);
  assert.equal(batchMgr.isSessionCleanupReserved(ID_BETA), false);

  // (a2) Busy turn on B while A is idle: batch reservation aborts synchronously
  // with SESSION_ACTIVE without terminating B or A and rolls back cleanly.
  const idleLeaseA = await batchMgr.acquire({
    threadId: 'thread-a2',
    cwd: '/tmp/ws-a',
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp'],
  });
  idleLeaseA.entry.initialized = { protocolVersion: 1 };
  idleLeaseA.entry.sessionId = ID_ALPHA;
  await idleLeaseA.release({ keepAlive: true });

  const busyLeaseB = await batchMgr.acquire({
    threadId: 'thread-b2',
    cwd: '/tmp/ws-b',
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp'],
  });
  busyLeaseB.entry.initialized = { protocolVersion: 1 };
  busyLeaseB.entry.sessionId = ID_BETA;

  let busyMutationRan = false;
  await assert.rejects(
    () =>
      batchMgr.reserveSessionsForStorageMutation([ID_ALPHA, ID_BETA], async () => {
        busyMutationRan = true;
      }),
    (err) => err?.code === 'SESSION_ACTIVE',
    'refuses batch mutation when any target has a busy turn'
  );
  assert.equal(busyMutationRan, false);
  assert.equal(busyLeaseB.child.killed, false, 'never terminates busy turn B');
  assert.equal(idleLeaseA.child.killed, false, 'does not evict A when B is busy');
  assert.equal(batchMgr.isSessionCleanupReserved(ID_ALPHA), false);
  assert.equal(batchMgr.isSessionCleanupReserved(ID_BETA), false);

  // (a3) If a separate live busy turn binds to a target session ID while another
  // target is closing, the next pass detects `entry.busy` and aborts WITHOUT
  // killing the busy turn!
  const unkeyedBusy = await batchMgr.acquire({
    threadId: 'thread-c2',
    cwd: '/tmp/ws-c',
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp'],
  });
  unkeyedBusy.entry.initialized = { protocolVersion: 1 };
  // Pause teardown of thread-a2 so we can bind unkeyedBusy to ID_SUB_1 mid-close.
  let releaseKillA2 = null;
  const racePassMgr = createAntigravitySessionManager({
    spawnProcess: makeFakeChild,
    terminateProcess: async (child, threadId) => {
      if (threadId === 'thread-a-slow') {
        await new Promise((resolve) => {
          releaseKillA2 = () => {
            child.kill();
            resolve();
          };
        });
        return;
      }
      child.kill();
    },
    trackShutdown: () => {},
    sessionCloseTimeoutMs: 5,
  });
  const slowIdle = await racePassMgr.acquire({
    threadId: 'thread-a-slow',
    cwd: '/tmp/ws-a',
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp'],
  });
  slowIdle.entry.initialized = { protocolVersion: 1 };
  slowIdle.entry.sessionId = ID_ALPHA;
  await slowIdle.release({ keepAlive: true });

  const midBusy = await racePassMgr.acquire({
    threadId: 'thread-c-busy',
    cwd: '/tmp/ws-c',
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp'],
  });
  midBusy.entry.initialized = { protocolVersion: 1 };
  // sessionId not yet populated when batch reservation starts:
  const midRacePromise = racePassMgr.reserveSessionsForStorageMutation([ID_ALPHA, ID_SUB_1], async () => {
    throw new Error('must not execute mutation when a live busy turn binds to a target');
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  // Busy turn resolves its sessionId to ID_SUB_1 while ID_ALPHA is still tearing down.
  midBusy.entry.sessionId = ID_SUB_1;
  releaseKillA2();
  await assert.rejects(
    () => midRacePromise,
    (err) => err?.code === 'SESSION_ACTIVE',
    'detects newly bound busy session on re-check without terminating it'
  );
  assert.equal(midBusy.child.killed, false, 'busy turn must never be terminated');
  assert.equal(racePassMgr.isSessionCleanupReserved(ID_ALPHA), false);
  assert.equal(racePassMgr.isSessionCleanupReserved(ID_SUB_1), false);
  await midBusy.release({ keepAlive: false });
  await busyLeaseB.release({ keepAlive: false });
  await unkeyedBusy.release({ keepAlive: false });
  await batchMgr.disposeAll({ terminateBusy: true });

  // (b) 1,600 targets reserve iteratively without stack overflow and clean up.
  const largeMgr = createAntigravitySessionManager({
    spawnProcess: makeFakeChild,
    terminateProcess: async (child) => {
      child.kill();
    },
    trackShutdown: () => {},
    sessionCloseTimeoutMs: 5,
  });
  const manyIds = Array.from({ length: 1600 }, (_, i) => `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`);
  const warmLarge = await largeMgr.acquire({
    threadId: 'thread-large',
    cwd: '/tmp/ws-large',
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp'],
  });
  warmLarge.entry.initialized = { protocolVersion: 1 };
  warmLarge.entry.sessionId = manyIds[1599];
  await warmLarge.release({ keepAlive: true });

  const largeRes = await largeMgr.reserveSessionsForStorageMutation(manyIds, async () => {
    assert.equal(largeMgr.isSessionCleanupReserved(manyIds[0]), true);
    assert.equal(largeMgr.isSessionCleanupReserved(manyIds[1599]), true);
    return 'ok-1600';
  });
  assert.equal(largeRes, 'ok-1600');
  assert.equal(warmLarge.child.killed, true, 'evicts matching warm idle session in large batch');
  assert.equal(largeMgr.isSessionCleanupReserved(manyIds[0]), false);
  assert.equal(largeMgr.isSessionCleanupReserved(manyIds[1599]), false);
}

// --- Review Blocking #2: Retiring busy sessions after disposeAll({ terminateBusy: false }) ---
{
  const makeFakeChild = () => {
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
  };
  const retireMgr = createAntigravitySessionManager({
    spawnProcess: makeFakeChild,
    terminateProcess: async (child) => {
      child.kill();
    },
    trackShutdown: () => {},
    sessionCloseTimeoutMs: 5,
  });

  const retiringLease = await retireMgr.acquire({
    threadId: 'thread-retiring',
    cwd: '/tmp/ws-retire',
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp'],
  });
  retiringLease.entry.initialized = { protocolVersion: 1 };
  retiringLease.entry.sessionId = ID_ALPHA;

  // Orchestrator config update calls disposeAll({ terminateBusy: false }), clearing
  // `sessions` while the busy turn keeps running to completion.
  await retireMgr.disposeAll({ terminateBusy: false });
  assert.equal(retireMgr.snapshot().count, 0, 'sessions map cleared for new turns');
  assert.equal(retiringLease.child.killed, false, 'busy retiring turn still alive');

  let ranDuringRetire = false;
  await assert.rejects(
    () =>
      retireMgr.reserveSessionsForStorageMutation([ID_ALPHA], async () => {
        ranDuringRetire = true;
      }),
    (err) => err?.code === 'SESSION_ACTIVE',
    'storage reservation refuses retiring busy session with SESSION_ACTIVE'
  );
  assert.equal(ranDuringRetire, false);
  assert.equal(retiringLease.child.killed, false, 'refusal does not kill retiring busy turn');

  // Single-session cleanup reservation for a different thread also refuses.
  await assert.rejects(
    () =>
      retireMgr.withSessionCleanupReservation(
        ID_ALPHA,
        async () => {
          ranDuringRetire = true;
        },
        { allowThreadIds: ['other-thread'] }
      ),
    (err) => err?.code === 'SESSION_ACTIVE',
    'single-session reservation also sees retiring busy leases'
  );

  // Once the retiring turn releases its lease, the process is destroyed and
  // storage reservation succeeds cleanly.
  await retiringLease.release({ keepAlive: true });
  assert.equal(retiringLease.child.killed, true, 'retiring process destroyed on release');

  const afterRetire = await retireMgr.reserveSessionsForStorageMutation([ID_ALPHA], async () => 'mutated');
  assert.equal(afterRetire, 'mutated');
}

// --- Review Blocking #3: Bulk clean unverified cascade & ACP reservation -----
{
  // 1) Unparseable cascade child on preview refuses to mint token.
  const badPreviewCleanCtl = createAntigravityCleanupController({
    cleanFn: async () => ({
      ok: true,
      supported: true,
      version: '1.5.19',
      dryRun: true,
      matchedMain: 1,
      matchedSubagents: 1,
      totalMatched: 2,
      totalBytes: 20,
      totalSizeLabel: '20 B',
      items: [
        { id: ID_ALPHA, sizeLabel: '10 B', sizeBytes: 10, modifiedAt: '2026-10-12', role: 'main', parentId: null, title: 'A' },
      ],
      unparsedRowCount: 1,
    }),
  });
  const badCleanPreview = await badPreviewCleanCtl.handleClean({ dryRun: true, olderThan: '30d' });
  assert.equal(badCleanPreview.ok, false);
  assert.equal(badCleanPreview.reason, 'parse-error');

  // 2) Unparseable cascade child during destructive re-verification fails closed
  //    and never executes cleanFn({ dryRun: false }).
  let verifyUnparseable = false;
  let destructiveCleanCalled = false;
  const unverifiedVerifyCleanCtl = createAntigravityCleanupController({
    cleanFn: async (opts) => {
      if (!opts.dryRun) {
        destructiveCleanCalled = true;
        throw new Error('must never delete with unparseable cascade row');
      }
      if (verifyUnparseable) {
        return {
          ok: true,
          supported: true,
          version: '1.5.19',
          dryRun: true,
          matchedMain: 1,
          matchedSubagents: 1,
          totalMatched: 2,
          totalBytes: 20,
          totalSizeLabel: '20 B',
          items: [
            { id: ID_ALPHA, sizeLabel: '10 B', sizeBytes: 10, modifiedAt: '2026-10-12', role: 'main', parentId: null, title: 'A' },
          ],
          unparsedRowCount: 1,
        };
      }
      return {
        ok: true,
        supported: true,
        version: '1.5.19',
        dryRun: true,
        matchedMain: 1,
        matchedSubagents: 1,
        totalMatched: 2,
        totalBytes: 20,
        totalSizeLabel: '20 B',
        items: [
          { id: ID_ALPHA, sizeLabel: '10 B', sizeBytes: 10, modifiedAt: '2026-10-12', role: 'main', parentId: null, title: 'A' },
          { id: ID_SUB_1, sizeLabel: '10 B', sizeBytes: 10, modifiedAt: '2026-10-12', role: 'subagent', parentId: ID_ALPHA, title: 'Sub' },
        ],
        unparsedRowCount: 0,
      };
    },
  });
  const goodCleanPrev = await unverifiedVerifyCleanCtl.handleClean({ dryRun: true, olderThan: '30d' });
  assert.equal(goodCleanPrev.ok, true);
  verifyUnparseable = true;
  const failVerifyClean = await unverifiedVerifyCleanCtl.handleClean({
    dryRun: false,
    previewToken: goodCleanPrev.previewToken,
  });
  assert.equal(failVerifyClean.ok, false);
  assert.equal(failVerifyClean.reason, 'parse-error');
  assert.equal(destructiveCleanCalled, false);

  // 3) Bulk clean reserves the FULL verified cascade (main + subagent IDs) via
  //    AntigravitySessionManager and refuses with session-active if a subagent is busy.
  const makeFakeChild = () => {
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
  };
  const cleanSessionMgr = createAntigravitySessionManager({
    spawnProcess: makeFakeChild,
    terminateProcess: async (child) => child.kill(),
    trackShutdown: () => {},
    sessionCloseTimeoutMs: 5,
  });
  const reservedCleanSets = [];
  let cleanExecCount = 0;
  const reservedCleanCtl = createAntigravityCleanupController({
    withSessionReservation: (ids, fn) => {
      reservedCleanSets.push(ids);
      return cleanSessionMgr.reserveSessionsForStorageMutation(ids, fn);
    },
    cleanFn: async (opts) => {
      if (!opts.dryRun) cleanExecCount += 1;
      return {
        ok: true,
        supported: true,
        version: '1.5.19',
        dryRun: Boolean(opts.dryRun),
        matchedMain: 1,
        matchedSubagents: 1,
        totalMatched: 2,
        totalBytes: 20,
        totalSizeLabel: '20 B',
        items: [
          { id: ID_ALPHA, sizeLabel: '10 B', sizeBytes: 10, modifiedAt: '2026-10-12', role: 'main', parentId: null, title: 'A' },
          { id: ID_SUB_1, sizeLabel: '10 B', sizeBytes: 10, modifiedAt: '2026-10-12', role: 'subagent', parentId: ID_ALPHA, title: 'Sub' },
        ],
        unparsedRowCount: 0,
      };
    },
  });

  // Busy subagent in cascade blocks bulk clean!
  const subLease = await cleanSessionMgr.acquire({
    threadId: 'thread-sub-busy',
    cwd: '/tmp/ws-sub',
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp'],
  });
  subLease.entry.initialized = { protocolVersion: 1 };
  subLease.entry.sessionId = ID_SUB_1;

  const pCleanBusy = await reservedCleanCtl.handleClean({ dryRun: true, olderThan: '30d' });
  const rCleanBusy = await reservedCleanCtl.handleClean({ dryRun: false, previewToken: pCleanBusy.previewToken });
  assert.equal(rCleanBusy.ok, false);
  assert.equal(rCleanBusy.reason, 'session-active');
  assert.equal(cleanExecCount, 0, 'never deletes when a cascade child is busy');
  assert.deepEqual(reservedCleanSets, [[ID_ALPHA, ID_SUB_1]]);

  // Once subagent finishes and becomes idle warm, bulk clean evicts it and deletes.
  await subLease.release({ keepAlive: true });
  const pCleanOk = await reservedCleanCtl.handleClean({ dryRun: true, olderThan: '30d' });
  const rCleanOk = await reservedCleanCtl.handleClean({ dryRun: false, previewToken: pCleanOk.previewToken });
  assert.equal(rCleanOk.ok, true);
  assert.equal(cleanExecCount, 1);
  assert.equal(subLease.child.killed, true, 'evicts idle warm subagent before bulk clean');
}

// --- Review Medium #2: Compact completeness, bidirectional ID set, size staleness & cross-mutation invalidation ---
{
  // 1) Header declaring 2 matches with only 1 readable row refuses to mint token.
  const incompleteCompactCtl = createAntigravityCompactController({
    compactFn: async () => ({
      ok: true,
      supported: true,
      version: '1.5.20',
      mode: 'compact',
      dryRun: true,
      totalMatched: 2,
      totalBytes: 100,
      totalSizeLabel: '100 B',
      items: [{ id: ID_ALPHA, sizeLabel: '100 B', sizeBytes: 100 }],
      unparsedRowCount: 0,
    }),
  });
  const incompleteRes = await incompleteCompactCtl.handleCompact({ mode: 'compact', dryRun: true });
  assert.equal(incompleteRes.ok, false);
  assert.equal(incompleteRes.reason, 'parse-error');

  // 2) Duplicate IDs in preview output refuse to mint token.
  const dupCompactCtl = createAntigravityCompactController({
    compactFn: async () => ({
      ok: true,
      supported: true,
      version: '1.5.20',
      mode: 'compact',
      dryRun: true,
      totalMatched: 2,
      totalBytes: 200,
      totalSizeLabel: '200 B',
      items: [
        { id: ID_ALPHA, sizeLabel: '100 B', sizeBytes: 100 },
        { id: ID_ALPHA, sizeLabel: '100 B', sizeBytes: 100 },
      ],
      unparsedRowCount: 0,
    }),
  });
  const dupRes = await dupCompactCtl.handleCompact({ mode: 'compact', dryRun: true });
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.reason, 'parse-error');

  // 3) Reverification rejects smaller ID set, 0-match set, and replacement backup with changed size.
  let verifyMode = 'normal';
  let mutatedCount = 0;
  const staleCheckCtl = createAntigravityCompactController({
    compactFn: async (opts) => {
      if (!opts.dryRun) {
        mutatedCount += 1;
        return {
          ok: true,
          supported: true,
          version: '1.5.20',
          mode: opts.mode,
          dryRun: false,
          totalMatched: 2,
          totalBytes: 20 * 1024 * 1024,
          totalSizeLabel: '20.0 MB',
          items: [],
          compactedCount: 2,
        };
      }
      if (verifyMode === 'smaller' && opts.ids) {
        return {
          ok: true,
          supported: true,
          version: '1.5.20',
          mode: opts.mode,
          dryRun: true,
          totalMatched: 1,
          totalBytes: 10 * 1024 * 1024,
          totalSizeLabel: '10.0 MB',
          items: [{ id: ID_ALPHA, sizeLabel: '10.0 MB', sizeBytes: 10 * 1024 * 1024 }],
          unparsedRowCount: 0,
        };
      }
      if (verifyMode === 'empty' && opts.ids) {
        return {
          ok: true,
          supported: true,
          version: '1.5.20',
          mode: opts.mode,
          dryRun: true,
          totalMatched: 0,
          totalBytes: 0,
          totalSizeLabel: '0 B',
          items: [],
          unparsedRowCount: 0,
        };
      }
      if (verifyMode === 'changed-size' && opts.ids) {
        return {
          ok: true,
          supported: true,
          version: '1.5.20',
          mode: opts.mode,
          dryRun: true,
          totalMatched: 1,
          totalBytes: 12 * 1024 * 1024,
          totalSizeLabel: '12.0 MB',
          items: [{ id: ID_ALPHA, sizeLabel: '12.0 MB', sizeBytes: 12 * 1024 * 1024 }],
          unparsedRowCount: 0,
        };
      }
      const list = opts.ids && opts.ids.length > 0 ? opts.ids : [ID_ALPHA, ID_BETA];
      const items = list.map((id) => ({ id, sizeLabel: '10.0 MB', sizeBytes: 10 * 1024 * 1024 }));
      return {
        ok: true,
        supported: true,
        version: '1.5.20',
        mode: opts.mode,
        dryRun: true,
        totalMatched: items.length,
        totalBytes: items.length * 10 * 1024 * 1024,
        totalSizeLabel: `${items.length * 10}.0 MB`,
        items,
        unparsedRowCount: 0,
      };
    },
  });

  // Smaller ID set on verify
  verifyMode = 'normal';
  const pSmaller = await staleCheckCtl.handleCompact({ mode: 'compact', dryRun: true });
  verifyMode = 'smaller';
  const rSmaller = await staleCheckCtl.handleCompact({ mode: 'compact', dryRun: false, previewToken: pSmaller.previewToken });
  assert.equal(rSmaller.ok, false);
  assert.equal(rSmaller.reason, 'preview-stale');

  // Empty set on verify
  verifyMode = 'normal';
  const pEmpty = await staleCheckCtl.handleCompact({ mode: 'compact', dryRun: true });
  verifyMode = 'empty';
  const rEmpty = await staleCheckCtl.handleCompact({ mode: 'compact', dryRun: false, previewToken: pEmpty.previewToken });
  assert.equal(rEmpty.ok, false);
  assert.equal(rEmpty.reason, 'preview-stale');

  // Replacement backup under same ID with changed size
  verifyMode = 'normal';
  const pChangedSize = await staleCheckCtl.handleCompact({ mode: 'undo', dryRun: true, ids: [ID_ALPHA] });
  verifyMode = 'changed-size';
  const rChangedSize = await staleCheckCtl.handleCompact({ mode: 'undo', dryRun: false, previewToken: pChangedSize.previewToken });
  assert.equal(rChangedSize.ok, false);
  assert.equal(rChangedSize.reason, 'preview-stale');
  assert.equal(mutatedCount, 0, 'never ran mutation on any stale verification');

  // 4) Intervening storage mutation invalidates outstanding tokens across BOTH controllers.
  let invalidateAll = () => {};
  const sharedCleanCtl = createAntigravityCleanupController({
    onMutated: () => invalidateAll(),
    cleanFn: async (opts) => ({
      ok: true,
      supported: true,
      version: '1.5.20',
      dryRun: Boolean(opts.dryRun),
      matchedMain: 1,
      matchedSubagents: 0,
      totalMatched: 1,
      totalBytes: 100,
      totalSizeLabel: '100 B',
      items: [{ id: ID_ALPHA, sizeLabel: '100 B', sizeBytes: 100, modifiedAt: '2026-10-12', role: 'main', parentId: null, title: 'A' }],
      unparsedRowCount: 0,
    }),
  });
  const sharedCompactCtl = createAntigravityCompactController({
    onMutated: () => invalidateAll(),
    compactFn: async (opts) => ({
      ok: true,
      supported: true,
      version: '1.5.20',
      mode: opts.mode,
      dryRun: Boolean(opts.dryRun),
      totalMatched: 1,
      totalBytes: 100,
      totalSizeLabel: '100 B',
      items: [{ id: ID_ALPHA, sizeLabel: '100 B', sizeBytes: 100 }],
      unparsedRowCount: 0,
      ...(opts.dryRun ? {} : { compactedCount: 1, restoredCount: 1, deletedCount: 1 }),
    }),
  });
  invalidateAll = () => {
    sharedCleanCtl.invalidatePreviews();
    sharedCompactCtl.invalidatePreviews();
  };

  // Mint compact + undo previews, then run clean -> both compact & undo tokens invalidated.
  const tokCompact = (await sharedCompactCtl.handleCompact({ mode: 'compact', dryRun: true })).previewToken;
  const tokUndo = (await sharedCompactCtl.handleCompact({ mode: 'undo', dryRun: true, ids: [ID_ALPHA] })).previewToken;
  const tokClean = (await sharedCleanCtl.handleClean({ dryRun: true, olderThan: '30d' })).previewToken;
  assert.equal((await sharedCleanCtl.handleClean({ dryRun: false, previewToken: tokClean })).ok, true);
  assert.equal(
    (await sharedCompactCtl.handleCompact({ mode: 'compact', dryRun: false, previewToken: tokCompact })).reason,
    'preview-expired'
  );
  assert.equal(
    (await sharedCompactCtl.handleCompact({ mode: 'undo', dryRun: false, previewToken: tokUndo })).reason,
    'preview-expired'
  );

  // Mint clean + delete-backups previews, then run compact -> both invalidated.
  const tokClean2 = (await sharedCleanCtl.handleClean({ dryRun: true, olderThan: '30d' })).previewToken;
  const tokDelBackups = (await sharedCompactCtl.handleCompact({ mode: 'delete-backups', dryRun: true })).previewToken;
  const tokCompact2 = (await sharedCompactCtl.handleCompact({ mode: 'compact', dryRun: true })).previewToken;
  assert.equal((await sharedCompactCtl.handleCompact({ mode: 'compact', dryRun: false, previewToken: tokCompact2 })).ok, true);
  assert.equal((await sharedCleanCtl.handleClean({ dryRun: false, previewToken: tokClean2 })).reason, 'preview-expired');
  assert.equal(
    (await sharedCompactCtl.handleCompact({ mode: 'delete-backups', dryRun: false, previewToken: tokDelBackups })).reason,
    'preview-expired'
  );
}

// --- Review Medium #3: Queued mutation expires while waiting on mutation lock ---
{
  let clockMs = 5_000_000;
  let releaseLock = null;
  let lockPromise = new Promise((resolve) => {
    releaseLock = resolve;
  });
  const withBlockedLock = (fn) => lockPromise.then(() => fn());

  let cleanDestructiveRan = false;
  const queuedCleanCtl = createAntigravityCleanupController({
    nowFn: () => clockMs,
    previewTtlMs: 60_000,
    withMutationLock: withBlockedLock,
    cleanFn: async (opts) => {
      if (!opts.dryRun) cleanDestructiveRan = true;
      return {
        ok: true,
        supported: true,
        version: '1.5.20',
        dryRun: Boolean(opts.dryRun),
        matchedMain: 1,
        matchedSubagents: 0,
        totalMatched: 1,
        totalBytes: 100,
        totalSizeLabel: '100 B',
        items: [{ id: ID_ALPHA, sizeLabel: '100 B', sizeBytes: 100, modifiedAt: '2026-10-12', role: 'main', parentId: null, title: 'A' }],
        unparsedRowCount: 0,
      };
    },
  });

  let compactDestructiveRan = false;
  const queuedCompactCtl = createAntigravityCompactController({
    nowFn: () => clockMs,
    previewTtlMs: 60_000,
    withMutationLock: withBlockedLock,
    compactFn: async (opts) => {
      if (!opts.dryRun) compactDestructiveRan = true;
      return {
        ok: true,
        supported: true,
        version: '1.5.20',
        mode: opts.mode,
        dryRun: Boolean(opts.dryRun),
        totalMatched: 1,
        totalBytes: 100,
        totalSizeLabel: '100 B',
        items: [{ id: ID_ALPHA, sizeLabel: '100 B', sizeBytes: 100 }],
        unparsedRowCount: 0,
      };
    },
  });

  const cleanPrev = await queuedCleanCtl.handleClean({ dryRun: true, olderThan: '30d' });
  const compactPrev = await queuedCompactCtl.handleCompact({ mode: 'compact', dryRun: true });

  // Submit both before expiry while lock is held.
  clockMs += 50_000;
  const pendingClean = queuedCleanCtl.handleClean({ dryRun: false, previewToken: cleanPrev.previewToken });
  const pendingCompact = queuedCompactCtl.handleCompact({ mode: 'compact', dryRun: false, previewToken: compactPrev.previewToken });

  // Tokens are consumed immediately so replay fails even before lock releases.
  assert.equal(
    (await queuedCleanCtl.handleClean({ dryRun: false, previewToken: cleanPrev.previewToken })).reason,
    'preview-expired'
  );
  assert.equal(
    (await queuedCompactCtl.handleCompact({ mode: 'compact', dryRun: false, previewToken: compactPrev.previewToken })).reason,
    'preview-expired'
  );

  // Advance clock past TTL while queued behind lock, then release lock.
  clockMs += 20_000;
  releaseLock();

  const [queuedCleanRes, queuedCompactRes] = await Promise.all([pendingClean, pendingCompact]);
  assert.equal(queuedCleanRes.ok, false);
  assert.equal(queuedCleanRes.reason, 'preview-expired');
  assert.equal(cleanDestructiveRan, false, 'queued clean does not execute after TTL expiry');

  assert.equal(queuedCompactRes.ok, false);
  assert.equal(queuedCompactRes.reason, 'preview-expired');
  assert.equal(compactDestructiveRan, false, 'queued compact does not execute after TTL expiry');
}

// --- Review Medium #4: Non-dry-run parsers require completion summary + partial failure UI helper ---
{
  const dryRunCompact = `Matched 1 conversation(s) to compact (10.1 MB on disk):
  ID                                    SIZE     MODIFIED    TITLE
  ${ID_ALPHA}  10.1 MB  2026-11-28  Sample
Dry run only; no changes made.
`;
  assert.throws(
    () => parseConversationsCompactOutput(dryRunCompact, { dryRun: false }),
    SyntaxError,
    'non-dry-run compact rejects dry-run-only stdout'
  );
  assert.throws(
    () =>
      parseConversationsCompactOutput(
        `Matched 1 conversation(s) to compact (10.1 MB on disk):\n  ID  SIZE  MODIFIED  TITLE\n  ${ID_ALPHA}  10.1 MB  2026-11-28  Sample\n`,
        { dryRun: false }
      ),
    SyntaxError,
    'non-dry-run compact requires Compacted summary'
  );

  assert.throws(
    () =>
      parseConversationsDeleteBackupsOutput(
        `  ${ID_ALPHA}  6.0 MB\n\nDry run only; no changes made.\n`,
        { dryRun: false }
      ),
    SyntaxError,
    'non-dry-run delete-backups rejects dry-run-only stdout'
  );
  assert.throws(
    () => parseConversationsDeleteBackupsOutput(`  ${ID_ALPHA}  6.0 MB\n`, { dryRun: false }),
    SyntaxError,
    'non-dry-run delete-backups requires Deleted summary'
  );

  assert.throws(
    () =>
      parseConversationsUndoOutput(
        `  ${ID_ALPHA}  10.1 MB\n\nDry run only; no changes made.\n`,
        { dryRun: false }
      ),
    SyntaxError,
    'non-dry-run undo rejects dry-run-only stdout'
  );
  assert.throws(
    () => parseConversationsUndoOutput(`  ${ID_ALPHA}  10.1 MB\n`, { dryRun: false }),
    SyntaxError,
    'non-dry-run undo requires Restored summary'
  );

  // Explicit empty output for non-dry-run still parses cleanly with 0 mutated.
  assert.equal(parseConversationsCompactOutput('No conversations to compact.\n', { dryRun: false }).compactedCount, 0);
  assert.equal(parseConversationsDeleteBackupsOutput('No pre-compact backups found.\n', { dryRun: false }).deletedCount, 0);
  assert.equal(parseConversationsUndoOutput('No pre-compact backups found.\n', { dryRun: false }).restoredCount, 0);

  // Partial-failure UI summary helper surfaces compacted & failed counts clearly.
  const fullFail = formatAntigravityCompactFailure({
    error: 'Error: 1 conversation(s) failed',
    compactedCount: 0,
    failedItems: [{ id: ID_BETA, error: 'unsupported schema' }],
  });
  assert.equal(fullFail.partial, false);
  assert.equal(fullFail.compactedCount, 0);
  assert.equal(fullFail.message, 'Error: 1 conversation(s) failed');

  const partialFail = formatAntigravityCompactFailure({
    error: 'Error: 1 conversation(s) failed (4444: unsupported schema)',
    compactedCount: 2,
    failedItems: [{ id: ID_BETA, error: 'unsupported schema' }],
  });
  assert.equal(partialFail.partial, true);
  assert.equal(partialFail.compactedCount, 2);
  assert.equal(partialFail.failedCount, 1);
  assert.match(partialFail.message, /Compacted 2 conversations, but 1 conversation failed/);
  assert.match(partialFail.message, /unsupported schema/);
}

console.log('antigravity session files tests: ok');
