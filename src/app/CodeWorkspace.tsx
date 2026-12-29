import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import '../styles/code-workspace.css';
import { keepThemeStylesLastInHead } from './themes/ThemeLayer';
import { ArrowUpRight, FileText, Folder, FolderOpen, Monitor, RefreshCw, Search, X } from 'lucide-react';

keepThemeStylesLastInHead();
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';
import { findProjectById, isNoProjectId, useOrionStore } from '../store';
import { CodeEditorPane } from './CodeEditorPane';
import { buildStudioUrl } from './buildLinks';
import {
  isPreviewFilePath,
  MAX_WATCHED_EDITOR_FILES,
  prioritizedWatchPaths,
  selectOpenFilePaths,
  selectOpenFileShellSignatures,
  selectWatchedLocalFilePaths,
} from './codeFiles';
import { flushEditorBuffers, saveEditorFile } from './editorSession';
import { guardDirtyFilesClose } from './dirtyFileGuard';
import { type FileTreeItem, FileTreeNode } from './fileTree';
import { formatShortcut, hasOpenModalOrPopover, isImeComposingEvent, isPrimaryMod } from './keyboardShortcuts';
import { SidebarFooter, type SidebarFooterProps } from './SidebarFooter';
import { useSidebarResize } from './useSidebarResize';
import {
  fetchWorkspaceFiles,
  invalidateWorkspaceFilesCache,
  rankWorkspaceFiles,
  type WorkspaceFileIndex,
} from './workspaceFiles';

type CodeWorkspaceProps = {
  runningAgentCount: number;
  turnRefreshTick: number;
  sidebarFooterProps: SidebarFooterProps;
};

const isPathWithin = (candidate: string, ancestor: string) =>
  candidate === ancestor || candidate.startsWith(`${ancestor}/`) || candidate.startsWith(`${ancestor}\\`);

const CODE_SIDEBAR_STORAGE_KEY = 'orion.codeSidebarWidth';

/**
 * Owns the Code tab's filesystem state so explorer reads and refreshes do not
 * re-render the much larger Agents shell. Store subscriptions intentionally
 * observe only file-tab metadata; Monaco keeps live file contents local.
 */
export const CodeWorkspace = React.memo(function CodeWorkspace({
  runningAgentCount,
  turnRefreshTick,
  sidebarFooterProps,
}: CodeWorkspaceProps) {
  const {
    projects,
    noProject,
    selectedProjectId,
    workspacePath,
    setWorkspacePath,
    activeFilePath,
    openFile,
    closeFile,
    setActiveFile,
    updateOpenFileContent,
    refreshOpenFileFromDisk,
    closeAllFiles,
  } = useOrionStore(
    useShallow((state) => ({
      projects: state.projects,
      noProject: state.noProject,
      selectedProjectId: state.selectedProjectId,
      workspacePath: state.workspacePath,
      setWorkspacePath: state.setWorkspacePath,
      activeFilePath: state.activeFilePath,
      openFile: state.openFile,
      closeFile: state.closeFile,
      setActiveFile: state.setActiveFile,
      updateOpenFileContent: state.updateOpenFileContent,
      refreshOpenFileFromDisk: state.refreshOpenFileFromDisk,
      closeAllFiles: state.closeAllFiles,
    }))
  );
  const openFileShellSignatures = useOrionStore(useShallow(selectOpenFileShellSignatures));
  const openFilePaths = useOrionStore(useShallow(selectOpenFilePaths));
  const watchedLocalFilePaths = useOrionStore(useShallow(selectWatchedLocalFilePaths));
  const openFiles = React.useMemo(() => useOrionStore.getState().openFiles, [openFileShellSignatures]);
  const selectedProject =
    findProjectById({ projects, noProject }, selectedProjectId) ??
    (isNoProjectId(selectedProjectId) ? null : (projects[0] ?? null));

  const [treeRoot, setTreeRoot] = useState<string | null>(null);
  const buildUrl = treeRoot && buildStudioUrl(projects.find((project) => project.path === treeRoot)?.buildProjectId);
  const [treeItems, setTreeItems] = useState<FileTreeItem[]>([]);
  const [treeRefreshToken, setTreeRefreshToken] = useState(0);
  const [explorerFilter, setExplorerFilter] = useState('');
  const [workspaceIndex, setWorkspaceIndex] = useState<WorkspaceFileIndex | null>(null);
  const workspaceFiles = workspaceIndex?.root === treeRoot ? workspaceIndex.files : [];
  const indexNotice = workspaceIndex?.root === treeRoot && workspaceIndex.incomplete ? (
    <p role="status" className="px-3 py-2 text-xs text-[var(--text-muted)]">
      Partial results from {workspaceFiles.length.toLocaleString()} indexed files. Open a smaller folder to narrow the search.
    </p>
  ) : null;
  const [quickOpenVisible, setQuickOpenVisible] = useState(false);
  const [quickOpenQuery, setQuickOpenQuery] = useState('');
  const [quickOpenIndex, setQuickOpenIndex] = useState(0);
  const quickOpenInputRef = useRef<HTMLInputElement | null>(null);
  const quickOpenListRef = useRef<HTMLDivElement | null>(null);
  const treeRootRef = useRef<string | null>(null);
  const loadRootSeqRef = useRef(0);
  const previousRunningAgentCountRef = useRef(runningAgentCount);
  const previousTurnRefreshTickRef = useRef(turnRefreshTick);
  const treeRefreshTimerRef = useRef<number | null>(null);
  const pendingDiskRefreshPathsRef = useRef(new Set<string>());
  const diskRefreshSequenceByPathRef = useRef(new Map<string, number>());
  const { sidebarRef, resizeHandle: sidebarResizeHandle } = useSidebarResize({
    storageKey: CODE_SIDEBAR_STORAGE_KEY,
    label: 'Explorer',
  });

  useEffect(() => {
    treeRootRef.current = workspacePath;
    setTreeRoot(workspacePath);
  }, [workspacePath]);

  const loadRoot = useCallback(async (root: string) => {
    if (!root || !window.orion) return;
    const seq = ++loadRootSeqRef.current;
    const items = await window.orion.readDirectory(root);
    if (treeRootRef.current !== root || loadRootSeqRef.current !== seq) return;
    setTreeItems(items);
  }, []);

  useEffect(() => {
    if (treeRoot) {
      void loadRoot(treeRoot);
    } else {
      setTreeItems([]);
    }
  }, [treeRoot, loadRoot]);

  const handleOpenFile = useCallback(
    async (filePath: string) => {
      if (!window.orion) return;
      const root = treeRootRef.current;
      if (isPreviewFilePath(filePath)) return openFile(filePath, '');
      const result = await window.orion.readFileResult(filePath).catch(() => ({ ok: false as const, error: 'Could not read file.' }));
      if (root !== useOrionStore.getState().workspacePath) return;
      if (!result.ok) {
        toast.error('Could not open file', { description: result.error });
        return;
      }
      openFile(filePath, result.content, { preview: result.preview });
    },
    [openFile]
  );

  const refreshOpenFilePathFromDisk = useCallback(
    (filePath: string) => {
      const openFile = useOrionStore.getState().openFiles.find((file) => file.path === filePath);
      if (!openFile || openFile.remote) {
        pendingDiskRefreshPathsRef.current.delete(filePath);
        return;
      }
      if (openFile.isDirty) {
        pendingDiskRefreshPathsRef.current.add(filePath);
        return;
      }

      pendingDiskRefreshPathsRef.current.delete(filePath);
      const sequence = (diskRefreshSequenceByPathRef.current.get(filePath) ?? 0) + 1;
      diskRefreshSequenceByPathRef.current.set(filePath, sequence);
      if (isPreviewFilePath(filePath)) {
        refreshOpenFileFromDisk(filePath);
        return;
      }

      return window.orion.readFileResult(filePath)
        .then((result) => {
          if (diskRefreshSequenceByPathRef.current.get(filePath) !== sequence) return;
          const latestFile = useOrionStore.getState().openFiles.find((file) => file.path === filePath);
          if (!latestFile) return;
          if (latestFile.isDirty) {
            pendingDiskRefreshPathsRef.current.add(filePath);
            return;
          }
          if (latestFile !== openFile) return;
          if (!result.ok) {
            toast.error('Could not refresh the externally changed file; the editor content was kept.');
            return;
          }
          if (latestFile.content !== result.content || latestFile.preview !== result.preview) {
            refreshOpenFileFromDisk(filePath, result.content, result.preview);
          }
        })
        .catch(() => {
          toast.error('Could not refresh the externally changed file; the editor content was kept.');
        });
    },
    [refreshOpenFileFromDisk]
  );

  useEffect(() => {
    if (!window.orion?.onFileChange) return undefined;
    const unsubscribe = window.orion.onFileChange((change) => {
      if (!change.exists) {
        pendingDiskRefreshPathsRef.current.delete(change.path);
        diskRefreshSequenceByPathRef.current.set(
          change.path,
          (diskRefreshSequenceByPathRef.current.get(change.path) ?? 0) + 1
        );
        const openFile = useOrionStore.getState().openFiles.find((file) => file.path === change.path);
        if (!openFile) return;
        const fileName = change.path.split(/[\\/]/).pop() || 'The file';
        if (openFile.isDirty) {
          toast.warning(`${fileName} was deleted externally. Your unsaved changes were kept.`);
          return;
        }
        closeFile(change.path);
        toast.warning(`${fileName} was deleted externally, so its tab was closed.`);
        return;
      }
      refreshOpenFilePathFromDisk(change.path);
    });
    return unsubscribe;
  }, [closeFile, refreshOpenFilePathFromDisk]);

  // Reconcile after registration. Code unmounts in Settings and Agents, and
  // the initial watcher stat alone cannot tell what changed while hidden.
  const watchedPathsRef = useRef(new Set<string>());
  const priorityPath = watchedLocalFilePaths.length > MAX_WATCHED_EDITOR_FILES ? activeFilePath : null;
  useEffect(() => {
    if (!window.orion?.setWatchedFiles) return;
    const paths = prioritizedWatchPaths(watchedLocalFilePaths, priorityPath);
    const next = new Set(paths);
    let cancelled = false;
    void window.orion.setWatchedFiles(paths).then(async () => {
      if (cancelled) return;
      const added = paths.filter(path => !watchedPathsRef.current.has(path));
      // Bound simultaneous disk reads and IPC copies on a large remount.
      for (let i = 0; i < added.length && !cancelled; i += 4) {
        await Promise.all(added.slice(i, i + 4).map(refreshOpenFilePathFromDisk));
      }
      if (!cancelled) watchedPathsRef.current = next;
    }).catch(() => {
      if (!cancelled) toast.warning('Could not watch editor files for changes.');
    });
    return () => { cancelled = true; };
  }, [watchedLocalFilePaths, priorityPath, refreshOpenFilePathFromDisk]);

  // If a disk change arrived while the user had unsaved edits, keep their
  // buffer. As soon as the tab becomes clean again, adopt the latest disk
  // version instead of leaving the skipped change stale forever.
  useEffect(() => {
    const openPaths = new Set(openFilePaths);
    for (const filePath of pendingDiskRefreshPathsRef.current) {
      if (!openPaths.has(filePath)) {
        pendingDiskRefreshPathsRef.current.delete(filePath);
        continue;
      }
      const openFile = useOrionStore.getState().openFiles.find((file) => file.path === filePath);
      if (!openFile?.isDirty) refreshOpenFilePathFromDisk(filePath);
    }
  }, [openFilePaths, openFileShellSignatures, refreshOpenFilePathFromDisk]);

  useEffect(
    () => () => {
      diskRefreshSequenceByPathRef.current.clear();
      watchedPathsRef.current.clear();
      void window.orion?.setWatchedFiles([]);
    },
    []
  );

  const loadChildren = useCallback(async (dirPath: string): Promise<FileTreeItem[]> => {
    if (!window.orion) return [];
    return window.orion.readDirectory(dirPath);
  }, []);

  const refreshTree = useCallback(() => {
    if (treeRoot) {
      invalidateWorkspaceFilesCache(treeRoot);
      void loadRoot(treeRoot);
      if (quickOpenVisible || explorerFilter.trim()) {
        void fetchWorkspaceFiles(treeRoot, { force: true }).then((files) => {
          if (treeRootRef.current === treeRoot) setWorkspaceIndex(files);
        });
      }
    }
    setTreeRefreshToken((value) => value + 1);
  }, [explorerFilter, loadRoot, quickOpenVisible, treeRoot]);

  // Reset filter/quick-open file list when switching workspace root.
  useEffect(() => {
    setWorkspaceIndex(null);
    setExplorerFilter('');
    setQuickOpenVisible(false);
    setQuickOpenQuery('');
  }, [treeRoot]);

  // Lazily index workspace files when Explorer filter or ⌘P Quick-Open is used.
  useEffect(() => {
    if (!treeRoot || (!quickOpenVisible && !explorerFilter.trim())) return undefined;
    let active = true;
    void fetchWorkspaceFiles(treeRoot).then((files) => {
      if (active && treeRootRef.current === treeRoot) setWorkspaceIndex(files);
    });
    return () => {
      active = false;
    };
  }, [explorerFilter, quickOpenVisible, treeRoot]);

  // ⌘P / Ctrl+P opens Quick-Open in the Code tab.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposingEvent(event)) return;
      if (!isPrimaryMod(event) || event.shiftKey || event.key.toLowerCase() !== 'p') return;
      if (!treeRoot) return;
      if (!quickOpenVisible && hasOpenModalOrPopover()) return;
      event.preventDefault();
      event.stopPropagation();
      setQuickOpenVisible((open) => {
        const next = !open;
        if (next) {
          setQuickOpenQuery('');
          setQuickOpenIndex(0);
          requestAnimationFrame(() => quickOpenInputRef.current?.focus());
        }
        return next;
      });
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [quickOpenVisible, treeRoot]);

  const filteredExplorerFiles = useMemo(
    () => (explorerFilter.trim() ? rankWorkspaceFiles(workspaceFiles, explorerFilter, 80) : []),
    [explorerFilter, workspaceFiles]
  );

  const quickOpenMatches = useMemo(
    () => (quickOpenVisible ? rankWorkspaceFiles(workspaceFiles, quickOpenQuery, 40) : []),
    [quickOpenQuery, quickOpenVisible, workspaceFiles]
  );

  useEffect(() => {
    setQuickOpenIndex(0);
  }, [quickOpenQuery, quickOpenVisible]);

  useEffect(() => {
    if (!quickOpenVisible) return;
    quickOpenListRef.current
      ?.querySelector<HTMLElement>(`[data-quick-open-index="${quickOpenIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [quickOpenIndex, quickOpenVisible]);

  const requestCloseFile = useCallback(
    async (filePath: string) => {
      flushEditorBuffers();
      const target = useOrionStore.getState().openFiles.find((file) => file.path === filePath);
      if (!target) return;
      const decision = await guardDirtyFilesClose({
        files: [target],
        saveFile: saveEditorFile,
      });
      if (decision === 'proceed') closeFile(filePath);
    },
    [closeFile]
  );

  const requestCloseAllFiles = useCallback(
    async (actionLabel?: string): Promise<boolean> => {
      flushEditorBuffers();
      const currentFiles = useOrionStore.getState().openFiles;
      const decision = await guardDirtyFilesClose({
        files: currentFiles,
        saveFile: saveEditorFile,
        actionLabel,
      });
      if (decision !== 'proceed') return false;
      closeAllFiles();
      return true;
    },
    [closeAllFiles]
  );

  useEffect(() => {
    const turnCompleted =
      runningAgentCount < previousRunningAgentCountRef.current ||
      turnRefreshTick !== previousTurnRefreshTickRef.current;
    previousRunningAgentCountRef.current = runningAgentCount;
    previousTurnRefreshTickRef.current = turnRefreshTick;
    if (!turnCompleted) return;
    if (treeRefreshTimerRef.current !== null) window.clearTimeout(treeRefreshTimerRef.current);
    treeRefreshTimerRef.current = window.setTimeout(() => {
      treeRefreshTimerRef.current = null;
      refreshTree();
    }, 300);
  }, [runningAgentCount, turnRefreshTick, refreshTree]);

  useEffect(
    () => () => {
      if (treeRefreshTimerRef.current !== null) window.clearTimeout(treeRefreshTimerRef.current);
    },
    []
  );

  const handleDeleteTreeItem = useCallback(
    async (item: FileTreeItem) => {
      if (!window.orion) return;
      const dirty = useOrionStore.getState().openFiles.filter(file => file.isDirty && isPathWithin(file.path, item.path));
      if (dirty.length) {
        toast.error('Save or close your unsaved files before deleting ' + item.name + '.');
        return;
      }
      const confirmed = await window.orion.confirmDeletePath({
        path: item.path,
        isDirectory: item.isDirectory,
      });
      if (!confirmed) return;
      const ok = await window.orion.deletePath(item.path);
      if (!ok) {
        toast.error(`Could not delete ${item.name}`);
        return;
      }
      for (const file of useOrionStore.getState().openFiles) {
        if (!file.isDirty && isPathWithin(file.path, item.path)) closeFile(file.path);
      }
      toast.success(`Deleted ${item.name}`);
      refreshTree();
    },
    [closeFile, refreshTree]
  );

  const handleTreeItemRenamed = useCallback(
    async (oldPath: string, newPath: string, _isDirectory: boolean) => {
      flushEditorBuffers();
      const currentOpenFiles = useOrionStore.getState().openFiles;
      const activePathBeforeRename = useOrionStore.getState().activeFilePath;
      const renamedOpenFiles = currentOpenFiles
        .filter((file) => isPathWithin(file.path, oldPath))
        .map((file) => ({
          file,
          newPath: `${newPath}${file.path.slice(oldPath.length)}`,
        }));

      for (const { file } of renamedOpenFiles) {
        closeFile(file.path);
      }
      for (const { file, newPath: renamedPath } of renamedOpenFiles) {
        if (file.isDirty) {
          openFile(renamedPath, file.savedContent ?? file.content);
          updateOpenFileContent(renamedPath, file.content);
        } else {
          await handleOpenFile(renamedPath);
        }
      }

      if (activePathBeforeRename) {
        const renamedActivePath =
          renamedOpenFiles.find(({ file }) => file.path === activePathBeforeRename)?.newPath ?? activePathBeforeRename;
        if (useOrionStore.getState().openFiles.some((file) => file.path === renamedActivePath)) {
          setActiveFile(renamedActivePath);
        }
      }
      refreshTree();
    },
    [closeFile, handleOpenFile, openFile, refreshTree, setActiveFile, updateOpenFileContent]
  );

  const handleOpenFolderForCode = useCallback(async () => {
    if (!window.orion) return;
    const dir = await window.orion.openDirectory();
    if (!dir) return;
    if (dir !== useOrionStore.getState().workspacePath) {
      const ok = await requestCloseAllFiles('opening another folder');
      if (!ok) return;
    }
    setWorkspacePath(dir);
    toast.success('Workspace opened');
  }, [requestCloseAllFiles, setWorkspacePath]);

  const handleUseSelectedProject = useCallback(async () => {
    if (!selectedProject) {
      await handleOpenFolderForCode();
      return;
    }
    if (selectedProject.path !== useOrionStore.getState().workspacePath) {
      const ok = await requestCloseAllFiles(`switching to ${selectedProject.name}`);
      if (!ok) return;
    }
    setWorkspacePath(selectedProject.path);
    toast.info(`Opened ${selectedProject.name}`);
  }, [handleOpenFolderForCode, requestCloseAllFiles, selectedProject, setWorkspacePath]);

  return (
    <>
      <div className="sidebar code-sidebar" ref={sidebarRef}>
        <div className="sidebar-header">
          <span>Explorer</span>
          <div className="flex gap-1">
            {treeRoot && (
              <button
                type="button"
                onClick={() => {
                  setQuickOpenVisible(true);
                  setQuickOpenQuery('');
                  setQuickOpenIndex(0);
                  requestAnimationFrame(() => quickOpenInputRef.current?.focus());
                }}
                className="btn secondary small"
                title={`Quick open file (${formatShortcut('P')})`}
                aria-label="Quick open file"
              >
                <Search size={12} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleOpenFolderForCode()}
              className="btn secondary small"
              title="Open folder"
              aria-label="Open folder"
            >
              <FolderOpen size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => void handleUseSelectedProject()}
              className="btn secondary small"
              title="Use selected project as workspace"
              aria-label="Use selected project as workspace"
            >
              <Folder size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => {
                refreshTree();
              }}
              className="btn secondary small"
              title="Refresh explorer"
              aria-label="Refresh explorer"
            >
              <RefreshCw size={13} aria-hidden="true" />
            </button>
          </div>
        </div>

        {buildUrl && (
          <button
            type="button"
            className="mx-2 mb-1 inline-flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            onClick={() => void window.orion?.openExternalUrl(buildUrl)}
            title="Open this project in Durango Build"
          >
            Return to Build <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        )}
        {treeRoot && (
          <div className="px-2 pb-1.5 pt-1">
            <div className="flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-base)_55%,transparent)] px-2 focus-within:border-[var(--border-strong)]">
              <Search size={12} className="shrink-0 text-[var(--text-muted)]" />
              <input
                type="text"
                value={explorerFilter}
                onChange={(event) => setExplorerFilter(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && explorerFilter) {
                    event.preventDefault();
                    setExplorerFilter('');
                  } else if (event.key === 'Enter' && filteredExplorerFiles[0]) {
                    event.preventDefault();
                    void handleOpenFile(filteredExplorerFiles[0].fullPath);
                  }
                }}
                placeholder={`Filter files… (${formatShortcut('P')})`}
                aria-label="Filter workspace files"
                className="min-w-0 flex-1 bg-transparent text-[11.5px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
              />
              {explorerFilter && (
                <button
                  type="button"
                  onClick={() => setExplorerFilter('')}
                  aria-label="Clear filter"
                  className="inline-flex h-4 w-4 items-center justify-center rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X size={11} />
                </button>
              )}
            </div>
          </div>
        )}

        <div className="sidebar-content">
          {!treeRoot && (
            <div className="empty-state p-6">
              <Folder size={32} />
              <div className="mt-1">No folder open</div>
              <button type="button" onClick={() => void handleOpenFolderForCode()} className="btn mt-3">
                Open Folder
              </button>
              {projects.length > 0 && (
                <div className="mt-4 text-[11px] text-[#777]">Or select a project in Agents tab</div>
              )}
            </div>
          )}

          {treeRoot && explorerFilter.trim() && (
            <div className="flex flex-col gap-0.5 px-1.5 py-1">
              {indexNotice}
              {filteredExplorerFiles.map((file) => {
                const isActive = file.fullPath === activeFilePath;
                const dir = file.relativePath.includes('/')
                  ? file.relativePath.slice(0, file.relativePath.lastIndexOf('/'))
                  : '';
                return (
                  <button
                    key={file.fullPath}
                    type="button"
                    onClick={() => void handleOpenFile(file.fullPath)}
                    title={file.relativePath}
                    className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[12px] transition-colors ${
                      isActive
                        ? 'bg-[var(--bg-hover)] text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <FileText size={12} className="shrink-0 opacity-70" />
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-medium text-[var(--text-primary)]">{file.name}</span>
                      {dir && <span className="ml-1.5 text-[10.5px] text-[var(--text-muted)]">{dir}</span>}
                    </span>
                  </button>
                );
              })}
              {filteredExplorerFiles.length === 0 && (
                <div className="px-2 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                  {workspaceIndex ? 'No matching files' : 'Indexing files…'}
                </div>
              )}
            </div>
          )}

          {treeRoot && !explorerFilter.trim() && (
            <div className="file-tree pt-1">
              {treeItems.map((item) => (
                <FileTreeNode
                  key={item.path}
                  item={item}
                  onFileClick={handleOpenFile}
                  activePath={activeFilePath}
                  loadChildren={loadChildren}
                  rootPath={treeRoot}
                  refreshToken={treeRefreshToken}
                  onRequestDelete={handleDeleteTreeItem}
                  onRenamed={handleTreeItemRenamed}
                />
              ))}
            </div>
          )}
        </div>
        <SidebarFooter {...sidebarFooterProps} />
        {sidebarResizeHandle}
      </div>

      <div className="panel">
        {openFiles.length > 0 && (
          <div className="editor-tabs" role="tablist" aria-label="Open files">
            {openFiles.map((file) => {
              if (!file?.path) return null;
              const fileName = file.path.split(/[\\/]/).pop() || file.path;
              const isActive = file.path === activeFilePath;
              return (
                <div
                  key={file.path}
                  className={`editor-tab ${isActive ? 'active' : ''} ${file.remote ? 'remote' : ''}`}
                >
                  <button
                    type="button"
                    className="editor-tab-select"
                    role="tab"
                    tabIndex={0}
                    aria-selected={isActive}
                    title={file.remote ? `${file.remote.machineName}: ${file.remote.hostPath}` : file.path}
                    onClick={() => setActiveFile(file.path)}
                  >
                    {file.remote && (
                      <span className="editor-tab-remote-badge" title={`From ${file.remote.machineName}`}>
                        <Monitor size={10} aria-hidden="true" />
                        <span>{file.remote.machineName}</span>
                      </span>
                    )}
                    <span className="truncate">{fileName}</span>
                    {file.isDirty && <span className="text-[#f4a261]">●</span>}
                  </button>
                  <button
                    type="button"
                    className="close"
                    aria-label={`Close ${fileName}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      void requestCloseFile(file.path);
                    }}
                  >
                    <X size={13} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <CodeEditorPane
          onRequestCloseFile={requestCloseFile}
        />
      </div>

      {quickOpenVisible &&
        typeof document !== 'undefined' &&
        document.body &&
        createPortal(
          <div
            className="fixed inset-0 z-[1220] flex items-start justify-center bg-[rgb(8_8_10_/_0.58)] px-4 pt-[12vh] backdrop-blur-[4px] [-webkit-app-region:no-drag]"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setQuickOpenVisible(false);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Quick open file"
              className="flex max-h-[64vh] w-full max-w-[520px] flex-col overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-strong)] bg-[color-mix(in_srgb,var(--bg-elevated)_95%,var(--bg-base))] text-[var(--text-primary)] shadow-[var(--shadow-lg),0_0_0_1px_rgb(255_255_255_/_0.04)]"
            >
              <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
                <Search size={15} className="shrink-0 text-[var(--text-muted)]" />
                <input
                  ref={quickOpenInputRef}
                  autoFocus
                  type="text"
                  value={quickOpenQuery}
                  onChange={(event) => setQuickOpenQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (isImeComposingEvent(event)) return;
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      setQuickOpenVisible(false);
                      return;
                    }
                    if (event.key === 'ArrowDown' && quickOpenMatches.length > 0) {
                      event.preventDefault();
                      setQuickOpenIndex((index) => (index + 1) % quickOpenMatches.length);
                      return;
                    }
                    if (event.key === 'ArrowUp' && quickOpenMatches.length > 0) {
                      event.preventDefault();
                      setQuickOpenIndex((index) => (index - 1 + quickOpenMatches.length) % quickOpenMatches.length);
                      return;
                    }
                    if (event.key === 'Enter' && quickOpenMatches[quickOpenIndex]) {
                      event.preventDefault();
                      const chosen = quickOpenMatches[quickOpenIndex];
                      setQuickOpenVisible(false);
                      void handleOpenFile(chosen.fullPath);
                    }
                  }}
                  placeholder="Go to file…"
                  aria-label="Go to file"
                  className="min-w-0 flex-1 bg-transparent text-[13.5px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
                />
                <kbd className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-sans text-[10px] text-[var(--text-muted)]">
                  Esc
                </kbd>
              </div>
              {indexNotice}
              <div ref={quickOpenListRef} role="listbox" className="min-h-0 flex-1 overflow-y-auto p-1.5">
                {quickOpenMatches.map((file, index) => {
                  const active = index === quickOpenIndex;
                  const dir = file.relativePath.includes('/')
                    ? file.relativePath.slice(0, file.relativePath.lastIndexOf('/'))
                    : '';
                  return (
                    <button
                      key={file.fullPath}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-quick-open-index={index}
                      onMouseMove={() => {
                        if (!active) setQuickOpenIndex(index);
                      }}
                      onClick={() => {
                        setQuickOpenVisible(false);
                        void handleOpenFile(file.fullPath);
                      }}
                      className={`flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left transition-colors ${
                        active
                          ? 'bg-[var(--bg-hover)] text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <FileText size={13} className="shrink-0 text-[var(--text-muted)]" />
                      <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                        {file.name}
                      </span>
                      {dir && (
                        <span className="min-w-0 flex-1 truncate text-right text-[11px] text-[var(--text-muted)]">
                          {dir}
                        </span>
                      )}
                    </button>
                  );
                })}
                {quickOpenMatches.length === 0 && (
                  <div className="px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">
                    {workspaceIndex ? 'No matching files in workspace' : 'Indexing files…'}
                  </div>
                )}
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
});
