import React from 'react';
import { toast } from 'sonner';
import { useOrionStore } from '../store';
import type { OpenFile } from '../store/types';
import { confirmDialogThreeWay } from './ConfirmDialog';
import { isPreviewFilePath } from './codeFiles';

const DiffEditor = React.lazy(() => import('../MonacoEditor').then(module => ({ default: module.DiffEditor })));

// Only dirty transitions invalidate global store subscribers. The live text
// belongs to this particular tab, never to a future tab at the same path.
const liveText = new WeakMap<OpenFile, string>();
const findFile = (path: string) => useOrionStore.getState().openFiles.find(file => file.path === path);
export const editorText = (file: OpenFile) => liveText.get(file) ?? file.content;
let scheduleDrafts = () => {};

export function editFile(path: string, value: string) {
  const file = findFile(path);
  if (!file || file.remote || file.preview || isPreviewFilePath(path)) return;
  if (value === (file.savedContent ?? file.content)) {
    if (file.isDirty) useOrionStore.getState().markFileSaved(path, value);
  } else if (!file.isDirty) {
    useOrionStore.getState().updateOpenFileContent(path, value);
  } else {
    liveText.set(file, value);
    scheduleDrafts();
  }
}

export function flushEditorBuffers() {
  for (const file of useOrionStore.getState().openFiles) {
    if (file.isDirty && liveText.has(file)) {
      useOrionStore.getState().updateOpenFileContent(file.path, editorText(file));
    }
  }
}

const pendingWrites = new Map<string, Promise<boolean>>();
export function saveEditorFile(path: string): Promise<boolean> {
  const pending = pendingWrites.get(path);
  if (pending) return pending;
  const task = save(path).catch((error) => {
    toast.error('Could not save file', { description: String(error) });
    return false;
  }).finally(() => pendingWrites.delete(path));
  pendingWrites.set(path, task);
  return task;
}

async function save(path: string): Promise<boolean> {
  const file = findFile(path);
  if (!file?.isDirty || file.remote || file.preview || isPreviewFilePath(path)) return true;
  if (file.savedContent === undefined) {
    toast.error('Missing original file version. Copy your changes before reopening this file.');
    return false;
  }
  const content = editorText(file);
  let expected: string | null = file.savedContent;
  for (;;) {
    const result = await window.orion.writeFile(path, content, expected);
    const current = findFile(path);
    if (!current) return false;
    if (result.ok || result.conflict === content) {
      const latest = editorText(current);
      if (current !== file && (current.savedContent ?? current.content) !== file.savedContent) return false;
      useOrionStore.getState().markFileSaved(path, content, latest);
      return content === latest;
    }
    if (result.conflict === undefined) {
      toast.error(result.error);
      return false;
    }
    const disk = result.conflict;
    const action = await confirmDialogThreeWay({
      title: disk === null ? 'This file was deleted' : 'This file changed on disk',
      description: path,
      customBody: disk !== null ? (
        <div className="mt-3">
          <div className="mb-2 grid grid-cols-2 text-xs text-[var(--text-muted)]">
            <span>On disk</span><span>Your changes</span>
          </div>
          <React.Suspense fallback={<p>Loading comparison…</p>}>
            <DiffEditor original={disk} modified={content} theme="vs-dark" height="50vh"
              options={{ readOnly: true, automaticLayout: true, renderSideBySide: true, useInlineViewWhenSpaceIsLimited: false, ignoreTrimWhitespace: false }} />
          </React.Suspense>
        </div>
      ) : undefined,
      cancelLabel: 'Keep editing',
      secondaryLabel: disk === null ? undefined : 'Reload from disk',
      confirmLabel: disk === null ? 'Recreate' : 'Overwrite disk',
      focusCancel: true,
      tone: 'danger',
      testId: 'editor-save-conflict',
    });
    if (action === 'cancel' || findFile(path) !== current || editorText(current) !== content) return false;
    if (action === 'secondary' && disk !== null) {
      useOrionStore.getState().markFileSaved(path, disk);
      return true;
    }
    expected = disk;
  }
}

const snapshotDrafts = () => useOrionStore.getState().openFiles
  .filter(file => file.isDirty && !file.remote && !file.preview)
  .map(file => ({ path: file.path, content: editorText(file), savedContent: file.savedContent ?? file.content }));

// This listener lives above the Code tab so Settings, Agents, and a hidden
// editor all participate in both periodic recovery and the final quit guard.
export function startEditorRecovery() {
  const bridge = window.orion;
  if (!bridge?.loadEditorDrafts) return;
  let disposed = false;
  let loaded = false;
  let revision = 0;
  let savedRevision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    revision++;
    if (!loaded || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      const captured = revision;
      void bridge.saveEditorDrafts(snapshotDrafts()).then(() => {
        savedRevision = Math.max(savedRevision, captured);
      }).catch(() => {
        toast.error('Could not back up editor drafts. Save your changes before quitting.', { id: 'editor-drafts-error' });
      });
    }, 750);
  };
  scheduleDrafts = schedule;
  const unsubscribe = useOrionStore.subscribe((state, previous) => {
    if (state.openFiles === previous.openFiles) return;
    if (previous.openFiles.some(file => file.isDirty) || state.openFiles.some(file => file.isDirty)) schedule();
  });
  void bridge.loadEditorDrafts().then(drafts => {
    if (disposed) return;
    const store = useOrionStore.getState();
    let recovered = 0;
    for (const draft of drafts) {
      if (findFile(draft.path)?.isDirty || isPreviewFilePath(draft.path)) continue;
      store.openFile(draft.path, draft.savedContent);
      store.updateOpenFileContent(draft.path, draft.content);
      recovered++;
    }
    if (recovered) {
      toast.info('Recovered ' + recovered + (recovered === 1 ? ' editor draft' : ' editor drafts'), {
        action: { label: 'View in Code', onClick: () => {
          store.setSettingsOpen(false);
          store.setActiveTab('code');
        } },
      });
    }
    loaded = true;
    if (revision !== savedRevision) schedule();
  }).catch(() => toast.error('Editor drafts could not be loaded. Save your edits before quitting.'));

  const beforeUnload = (event: BeforeUnloadEvent) => {
    const snapshot = snapshotDrafts();
    if (!snapshot.length && (revision === savedRevision || !loaded)) return;
    if (bridge.confirmEditorClose(snapshot)) {
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    event.preventDefault();
    event.returnValue = false;
  };
  window.addEventListener('beforeunload', beforeUnload, true);
  return () => {
    disposed = true;
    clearTimeout(timer);
    unsubscribe();
    scheduleDrafts = () => {};
    window.removeEventListener('beforeunload', beforeUnload, true);
  };
}
