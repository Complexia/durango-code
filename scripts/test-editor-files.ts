import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createEditorFile,
  editorDraftStorage,
  listGitEditorFiles,
  listGitEditorRelativePaths,
  readEditorFile,
  writeEditorFile,
} from '../src/main/editor-files.js';
import { execFileAsync } from '../src/main/shell-env.js';
import { editFile, editorText, flushEditorBuffers, saveEditorFile, startEditorRecovery } from '../src/app/editorSession';
import {
  MAX_WATCHED_EDITOR_FILES,
  monacoModelMatchesPath,
  monacoModelUriForPath,
  prioritizedWatchPaths,
  selectOpenFilePaths,
} from '../src/app/codeFiles';
import { useConfirmDialog } from '../src/app/ConfirmDialog';
import { useOrionStore } from '../src/store';
import { fetchWorkspaceFiles, invalidateWorkspaceFilesCache, rankWorkspaceFiles, scoreWorkspaceFile } from '../src/app/workspaceFiles';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-files-'));
try {
  const file = path.join(dir, 'draft.txt');
  assert.equal((await createEditorFile(file, 'original')).ok, true);
  assert.equal((await createEditorFile(file, 'replaced')).ok, false);
  assert.equal((await readEditorFile(file)).content, 'original');
  await fs.chmod(file, 0o755);
  const saves = await Promise.all([
    writeEditorFile(file, 'first', 'original'),
    writeEditorFile(file, 'second', 'original'),
  ]);
  const saved = (await readEditorFile(file)).content;
  assert.equal(saves.filter(result => result.ok).length, 1);
  assert.equal(saves.find(result => !result.ok)?.conflict, saved);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(file)).mode & 0o777, 0o755);
    const alias = path.join(dir, 'alias');
    await fs.symlink(file, alias);
    assert.equal((await writeEditorFile(alias, 'short', saved)).ok, true);
    assert.equal((await fs.lstat(alias)).isSymbolicLink(), true);
    assert.equal((await readEditorFile(file)).content, 'short');
  }
  await fs.unlink(file);
  assert.equal((await writeEditorFile(file, 'new', saved)).conflict, null);
  assert.equal((await writeEditorFile(file, 'new', null)).ok, true);
  assert.equal((await writeEditorFile(file, 'clobber', null)).ok, false);

  await fs.writeFile(file, Buffer.alloc(6 * 1024 * 1024, 'a'));
  const preview = await readEditorFile(file);
  assert.equal(preview.preview, 'large');
  assert.equal(preview.content.length, 128 * 1024);
  assert.equal((await writeEditorFile(file, 'small', preview.content)).ok, false);
  assert.equal((await fs.stat(file)).size, 6 * 1024 * 1024);
  for (const bytes of [[0, 97], [192, 192]]) {
    await fs.writeFile(file, Buffer.from(bytes));
    assert.equal((await readEditorFile(file)).preview, 'binary');
  }
  await fs.writeFile(file, '\ufeffabc\r\n');
  assert.equal((await readEditorFile(file)).content, '\ufeffabc\r\n');
  await assert.rejects(readEditorFile(dir));

  // Real Git repository, including a tracked ignored path and a deep,
  // untracked project source. No hard-coded build/ exclusion in Git mode.
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  await fs.mkdir(path.join(dir, 'build'));
  await fs.writeFile(path.join(dir, 'build', 'source.ts'), 'ok');
  git('add', 'build/source.ts');
  await fs.writeFile(path.join(dir, '.gitignore'), 'build/\n*.tmp\n');
  await fs.writeFile(path.join(dir, 'build', 'generated.ts'), 'no');
  const deep = 'src/' + 'level/'.repeat(12);
  await fs.mkdir(path.join(dir, deep), { recursive: true });
  await fs.writeFile(path.join(dir, deep, 'still here.ts'), 'ok');
  const { files, incomplete } = await listGitEditorFiles(dir, {}, execFileAsync);
  assert.equal(incomplete, false);
  const compact = await listGitEditorRelativePaths(dir, {}, execFileAsync);
  assert.equal(compact.root, dir);
  assert.equal(compact.incomplete, false);
  assert.ok(compact.relativePaths.includes('build/source.ts'));
  assert.ok(compact.relativePaths.includes(deep + 'still here.ts'));
  const capped = await listGitEditorFiles(dir, { maxFiles: 1 }, execFileAsync);
  assert.equal(capped.incomplete, true);
  assert.equal(capped.files.length, 1);
  assert.ok(files.some(entry => entry.relativePath === 'build/source.ts'));
  assert.ok(files.some(entry => entry.relativePath === deep + 'still here.ts'));
  assert.ok(!files.some(entry => entry.name === 'generated.ts'));
  const nested = await listGitEditorFiles(path.join(dir, 'src'), {}, execFileAsync);
  assert.equal(nested.files[0].relativePath, deep.slice(4) + 'still here.ts');
  const many = Array.from({ length: 10_050 }, (_, i) => 'app/' + i + '.ts');
  const watched = prioritizedWatchPaths(many, many.at(-1)!);
  assert.equal(watched.length, MAX_WATCHED_EDITOR_FILES);
  assert.ok(watched.includes(many.at(-1)!));
  assert.deepEqual(prioritizedWatchPaths(['local'], 'remote'), ['local']);
  const { files: indexed } = await listGitEditorFiles(dir, {}, async () => ({ stdout: many.join('\0') }));
  assert.equal(indexed.length, many.length);
  for (const query of ['ts', 'app 99', 'ap0']) {
    const sorted = indexed.map(file => ({ file, score: scoreWorkspaceFile(file, query) }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.file.relativePath.length - b.file.relativePath.length ||
        a.file.relativePath.localeCompare(b.file.relativePath)).slice(0, 40).map(item => item.file);
    assert.deepEqual(rankWorkspaceFiles(indexed, query), sorted);
  }

  const drafts = editorDraftStorage(path.join(dir, 'drafts.json'));
  const snapshot = [{ path: file, content: 'edited', savedContent: 'old' }];
  const pendingDraft = drafts.save([]);
  drafts.flush(snapshot);
  await pendingDraft;
  assert.deepEqual(await drafts.load(), snapshot);
  if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(dir, 'drafts.json'))).mode & 0o777, 0o600);

  let unload: (event: Event) => void;
  let guarded: typeof snapshot = [];
  let finishSave: (result: { ok: true }) => void;
  let finishIndex: (files: unknown[]) => void;
  const bridge = {
    loadEditorDrafts: () => drafts.load(),
    saveEditorDrafts: (rows: typeof snapshot) => drafts.save(rows),
    confirmEditorClose: (rows: typeof snapshot) => { guarded = rows; return false; },
    writeFile: () => new Promise(resolve => { finishSave = resolve; }),
    listFiles: () => new Promise(resolve => { finishIndex = resolve; }),
  };
  globalThis.window = {
    orion: bridge,
    addEventListener: (name: string, fn: typeof unload) => { if (name === 'beforeunload') unload = fn; },
    removeEventListener: () => {},
  } as unknown as Window & typeof globalThis;
  const staleIndex = fetchWorkspaceFiles(dir);
  invalidateWorkspaceFilesCache(dir);
  finishIndex!(files);
  await staleIndex;
  const freshIndex = fetchWorkspaceFiles(dir);
  finishIndex!([]);
  assert.deepEqual((await freshIndex).files, []);

  // Slim `{ root, relativePaths, sep, incomplete }` IPC payload hydrates cleanly on POSIX and Windows.
  invalidateWorkspaceFilesCache(dir);
  const compactPosix = fetchWorkspaceFiles(dir);
  finishIndex!({ root: '/repo/', relativePaths: ['README.md', 'src/app/index.ts'], sep: '/', incomplete: false } as unknown as unknown[]);
  const hydratedPosix = await compactPosix;
  assert.deepEqual(hydratedPosix.files, [
    { relativePath: 'README.md', fullPath: '/repo/README.md', name: 'README.md' },
    { relativePath: 'src/app/index.ts', fullPath: '/repo/src/app/index.ts', name: 'index.ts' },
  ]);
  invalidateWorkspaceFilesCache('C:\\work\\proj');
  const compactWin = fetchWorkspaceFiles('C:\\work\\proj');
  finishIndex!({ root: 'C:\\work\\proj\\', relativePaths: ['src/main.ts'], sep: '\\', incomplete: true } as unknown as unknown[]);
  const hydratedWin = await compactWin;
  assert.equal(hydratedWin.incomplete, true);
  assert.deepEqual(hydratedWin.files, [
    { relativePath: 'src/main.ts', fullPath: 'C:\\work\\proj\\src\\main.ts', name: 'main.ts' },
  ]);
  invalidateWorkspaceFilesCache('C:/work/proj');
  const compactWinFwd = fetchWorkspaceFiles('C:/work/proj');
  finishIndex!({ root: 'C:/work/proj/', relativePaths: ['src/main.ts'], sep: '\\', incomplete: false } as unknown as unknown[]);
  const hydratedWinFwd = await compactWinFwd;
  assert.deepEqual(hydratedWinFwd.files, [
    { relativePath: 'src/main.ts', fullPath: 'C:\\work\\proj\\src\\main.ts', name: 'main.ts' },
  ]);

  const stop = startEditorRecovery();
  const state = useOrionStore.getState;
  for (let i = 0; i < 100 && !state().openFiles.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(state().openFiles[0].savedContent, 'old');
  editFile(file, 'newest');
  const event = new Event('beforeunload', { cancelable: true });
  unload!(event);
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(guarded, [{ path: file, content: 'newest', savedContent: 'old' }]);
  flushEditorBuffers();
  assert.equal(state().openFiles[0].content, 'newest');
  state().refreshOpenFileFromDisk(file, 'external');
  assert.equal(state().openFiles[0].savedContent, 'old');
  const writing = saveEditorFile(file);
  editFile(file, 'typed while saving');
  finishSave!({ ok: true });
  assert.equal(await writing, false);
  assert.equal(state().openFiles[0].savedContent, 'newest');
  assert.equal(editorText(state().openFiles[0]), 'typed while saving');

  const versions: string[] = [];
  bridge.writeFile = async (_path, _content, expected) => {
    versions.push(expected);
    return expected === 'newest' ? { ok: false, conflict: 'changed' } : { ok: true };
  };
  const conflict = saveEditorFile(file);
  await Promise.resolve();
  assert.equal(useConfirmDialog.getState().queue[0].options.testId, 'editor-save-conflict');
  useConfirmDialog.getState().settle(false, false, 'cancel');
  assert.equal(await conflict, false);
  assert.equal(state().openFiles[0].isDirty, true);
  const retry = saveEditorFile(file);
  await Promise.resolve();
  useConfirmDialog.getState().settle(true);
  assert.equal(await retry, true);
  assert.deepEqual(versions, ['newest', 'newest', 'changed']);
  assert.equal(state().openFiles[0].isDirty, false);

  // Exercise a real deleted file through the same conflict dialog. Racing a
  // recreation must never silently overwrite what another editor just wrote.
  bridge.writeFile = writeEditorFile;
  editFile(file, 'recreate me');
  await fs.unlink(file);
  const waitForConflict = async () => {
    for (let i = 0; i < 100 && !useConfirmDialog.getState().queue.length; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return useConfirmDialog.getState().queue[0].options;
  };
  const recreateRace = saveEditorFile(file);
  assert.equal((await waitForConflict()).confirmLabel, 'Recreate');
  await fs.writeFile(file, 'replacement');
  useConfirmDialog.getState().settle(true);
  assert.equal(await recreateRace, false);
  assert.equal(state().openFiles[0].isDirty, true);
  assert.equal(await fs.readFile(file, 'utf8'), 'replacement');
  const reload = saveEditorFile(file);
  assert.equal((await waitForConflict()).secondaryLabel, 'Reload from disk');
  useConfirmDialog.getState().settle(false, false, 'secondary');
  assert.equal(await reload, true);
  assert.equal(editorText(state().openFiles[0]), 'replacement');

  editFile(file, 'recovered text');
  await fs.unlink(file);
  const recreate = saveEditorFile(file);
  assert.equal((await waitForConflict()).confirmLabel, 'Recreate');
  useConfirmDialog.getState().settle(true);
  assert.equal(await recreate, true);
  assert.equal(await fs.readFile(file, 'utf8'), 'recovered text');
  editFile(file, 'another change');
  state().closeAllFiles();
  state().openFile(file, 'reopened');
  assert.equal(editorText(state().openFiles[0]), 'reopened');

  // Verify open-file path selector stability (required by Zustand useShallow / React 19
  // useSyncExternalStore) and Monaco model URI round-tripping through real Monaco URI.parse.
  const pathsFirst = selectOpenFilePaths(state());
  const pathsSecond = selectOpenFilePaths(state());
  assert.equal(pathsFirst, pathsSecond, 'selectOpenFilePaths must preserve array identity for unchanged openFiles');
  assert.deepEqual(pathsFirst, [file]);

  const monacoUriCases = [
    '/Users/alice/santa-letters/LEDGER.md',
    '/Users/alice/dir/file#1?v=2%20name.ts',
    '//server/share/file.ts',
    'C:\\Users\\alice\\file.ts',
    'c:\\Users\\alice\\file.ts',
    'remote://machine-1/Users/alice/LEDGER.md',
  ];
  const parsedUris: string[] = JSON.parse(
    execFileSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `import { URI } from 'monaco-editor/base/common/uri.js';
         const inputs = JSON.parse(process.argv[1]);
         console.log(JSON.stringify(inputs.map((raw) => URI.parse(raw).toString())));`,
        JSON.stringify(monacoUriCases.map((p) => monacoModelUriForPath(p))),
      ],
      { cwd: path.resolve(import.meta.dir, '..'), encoding: 'utf8' }
    )
  );
  assert.equal(new Set(parsedUris).size, monacoUriCases.length, 'Monaco tab URIs must be unique across distinct paths');
  const stubParser = {
    parse: (raw: string) => {
      const idx = monacoUriCases.findIndex((p) => monacoModelUriForPath(p) === raw);
      assert.notEqual(idx, -1);
      return { toString: () => parsedUris[idx] };
    },
  };
  for (let i = 0; i < monacoUriCases.length; i++) {
    assert.equal(
      monacoModelMatchesPath(parsedUris[i], monacoUriCases[i], stubParser),
      true,
      `Canonical Monaco model URI must match active tab path: ${monacoUriCases[i]}`
    );
    const other = monacoUriCases[(i + 1) % monacoUriCases.length];
    assert.equal(
      monacoModelMatchesPath(parsedUris[i], other, stubParser),
      false,
      `Canonical Monaco model URI must reject mismatched tab path: ${monacoUriCases[i]} vs ${other}`
    );
  }

  stop?.();
  console.log('Editor file safety, previews, Git index, conflicts and recovery passed.');
} finally {
  await fs.rm(dir, { recursive: true, force: true });
}
