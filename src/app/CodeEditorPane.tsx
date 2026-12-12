import { editFile, editorText, flushEditorBuffers, saveEditorFile } from './editorSession';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Code2, Eye, FileText, Monitor, RefreshCw } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useOrionStore } from '../store';
import { codeFilePreviewSrc, isPdfFilePath, isVideoFilePath } from './codeFiles';
import { getLanguageFromPath } from './language';
import { MarkdownBaseDirContext, MarkdownContent, MarkdownRemoteContext } from './markdown';
import { openRemoteLinkedFileInCode } from './remoteLinkedFiles';

// Keep both @monaco-editor/react and Monaco itself out of the startup graph.
// MonacoEditor configures the bundled Electron-safe loader when the Code
// editor is first rendered.
export const MonacoEditor = React.lazy(() => import('../MonacoEditor'));

export type CodeEditorPaneProps = {
  /** Guarded close handler invoked by ⌘W / Ctrl+W; falls back to direct closeFile. */
  onRequestCloseFile?: (path: string) => void;
};

const VideoPreview = ({ src, name }: { src: string; name: string }) => {
  const [failed, setFailed] = useState(false);
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-4 overflow-auto bg-black/20 p-6" role="region" aria-label="Video preview">
      {failed ? (
        <div className="max-w-md text-center text-sm text-[#aaa]" role="alert">
          This video could not be played. Its format or codec may not be supported by Durango Code, or the file may be unavailable.
        </div>
      ) : (
        <video
          className="min-h-0 max-h-full w-full rounded-lg bg-black object-contain"
          src={src}
          aria-label={name}
          controls
          playsInline
          preload="metadata"
          onError={() => setFailed(true)}
        />
      )}
    </div>
  );
};

/**
 * Keeps Monaco's per-keystroke updates inside the code pane. The shell only
 * observes tab metadata (path/dirty state), so editing no longer re-renders
 * the sidebar, transcript, settings, or composer.
 */
export const CodeEditorPane = React.memo(function CodeEditorPane({ onRequestCloseFile }: CodeEditorPaneProps) {
  const { activeFilePath, activeFile, closeFile } =
    useOrionStore(
      useShallow((state) => ({
        activeFilePath: state.activeFilePath,
        activeFile: state.openFiles.find((file) => file.path === state.activeFilePath),
        closeFile: state.closeFile,
      }))
    );
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const [editorBottomPadding, setEditorBottomPadding] = useState(280);
  const [markdownViews, setMarkdownViews] = useState<Record<string, 'code' | 'preview'>>({});
  const [refreshingRemote, setRefreshingRemote] = useState(false);

  useEffect(() => () => flushEditorBuffers(), [activeFilePath]);

  useEffect(() => {
    const editorContainer = editorContainerRef.current;
    if (!editorContainer) return undefined;

    const updatePadding = () => {
      const nextPadding = Math.round(editorContainer.clientHeight * 0.5);
      if (nextPadding > 0) setEditorBottomPadding(nextPadding);
    };

    updatePadding();
    const resizeObserver = new ResizeObserver(updatePadding);
    resizeObserver.observe(editorContainer);
    return () => resizeObserver.disconnect();
  }, []);

  const handleEditorChange = useCallback((value: string | undefined) => {
    if (activeFilePath && value !== undefined) editFile(activeFilePath, value);
  }, [activeFilePath]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (activeFilePath) void saveEditorFile(activeFilePath);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'w' && activeFilePath) {
        event.preventDefault();
        if (onRequestCloseFile) onRequestCloseFile(activeFilePath);
        else closeFile(activeFilePath);
      }
    };
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [activeFilePath, closeFile, onRequestCloseFile]);

  const currentLanguage = activeFilePath ? getLanguageFromPath(activeFilePath) : 'plaintext';
  const isMarkdownFile = Boolean(activeFilePath?.toLowerCase().endsWith('.md'));
  const isPdfFile = isPdfFilePath(activeFilePath);
  const isVideoFile = isVideoFilePath(activeFilePath);
  const isRemoteFile = Boolean(activeFile?.remote);
  const markdownView = activeFilePath
    ? (markdownViews[activeFilePath] ?? (isRemoteFile ? 'preview' : 'code'))
    : 'code';
  const activeBuffer =
    activeFilePath && activeFile
      ? editorText(activeFile)
      : undefined;
  const markdownBaseDirs = React.useMemo(() => {
    const baseSourcePath = activeFile?.remote?.hostPath ?? activeFilePath;
    if (!baseSourcePath) return [];
    const lastSeparator = Math.max(baseSourcePath.lastIndexOf('/'), baseSourcePath.lastIndexOf('\\'));
    return lastSeparator > 0 ? [baseSourcePath.slice(0, lastSeparator)] : [];
  }, [activeFile?.remote?.hostPath, activeFilePath]);
  const markdownRemoteTarget = React.useMemo(
    () =>
      activeFile?.remote
        ? {
            machineId: activeFile.remote.machineId,
            machineName: activeFile.remote.machineName,
          }
        : null,
    [activeFile?.remote?.machineId, activeFile?.remote?.machineName]
  );
  const previewFilePath = activeFile?.remote?.localPreviewPath ?? activeFilePath;
  const previewSrc = previewFilePath && (isPdfFile || isVideoFile)
    ? codeFilePreviewSrc(previewFilePath, activeFile?.diskRevision ?? 0)
    : '';

  const refreshActiveRemoteFile = useCallback(async () => {
    const remote = activeFile?.remote;
    if (!remote || refreshingRemote) return;
    setRefreshingRemote(true);
    try {
      await openRemoteLinkedFileInCode({
        target: {
          machineId: remote.machineId,
          machineName: remote.machineName,
        },
        href: remote.hostPath,
        switchToCode: false,
      });
    } finally {
      setRefreshingRemote(false);
    }
  }, [activeFile?.remote, refreshingRemote]);

  const setMarkdownView = useCallback(
    (view: 'code' | 'preview') => {
      if (!activeFilePath) return;
      setMarkdownViews((current) =>
        current[activeFilePath] === view ? current : { ...current, [activeFilePath]: view }
      );
    },
    [activeFilePath]
  );

  return (
    <div className="editor-container" ref={editorContainerRef}>
      {activeFilePath && activeFile ? (
        <>
          {activeFile.remote && (
            <div className="editor-remote-banner" role="status" aria-label={`Remote file from ${activeFile.remote.machineName}`}>
              <div className="editor-remote-banner-info">
                <span className="editor-remote-banner-machine">
                  <Monitor size={12} aria-hidden="true" />
                  <span>{activeFile.remote.machineName}</span>
                </span>
                <span className="editor-remote-banner-path" title={activeFile.remote.hostPath}>
                  {activeFile.remote.hostPath}
                </span>
                <span className="editor-remote-banner-readonly">Read-only</span>
              </div>
              <button
                type="button"
                className="editor-remote-banner-refresh"
                onClick={() => void refreshActiveRemoteFile()}
                disabled={refreshingRemote}
                title={`Reload from ${activeFile.remote.machineName}`}
              >
                <RefreshCw size={12} className={refreshingRemote ? 'animate-spin' : ''} aria-hidden="true" />
                <span>{refreshingRemote ? 'Refreshing…' : 'Refresh'}</span>
              </button>
            </div>
          )}

          <div className="editor-content">
            {activeFile.preview ? (
              <div className="flex h-full min-h-0 flex-col">
                <div role="status" className="border-b border-[var(--border-default)] px-4 py-2 text-xs text-[var(--text-muted)]">
                  {activeFile.preview === 'large'
                    ? 'Large file · Read-only preview of the first 128 KB'
                    : 'Binary or unsupported encoding · Read-only hex preview of up to 4 KB'}
                </div>
                <pre className="m-0 flex-1 overflow-auto p-4 font-mono text-xs">{activeBuffer}</pre>
              </div>
            ) : isVideoFile ? (
              <VideoPreview
                key={previewSrc}
                src={previewSrc}
                name={activeFilePath.split(/[\\/]/).pop() ?? 'Video preview'}
              />
            ) : isPdfFile ? (
              <div className="pdf-preview" role="document" aria-label="PDF preview">
                <iframe
                  key={`${activeFilePath}:${activeFile.diskRevision ?? 0}`}
                  src={previewSrc}
                  title={activeFilePath.split(/[\\/]/).pop() ?? 'PDF preview'}
                />
              </div>
            ) : isMarkdownFile && markdownView === 'preview' ? (
              <div className="markdown-preview" role="tabpanel" aria-label="Markdown preview">
                <MarkdownRemoteContext.Provider value={markdownRemoteTarget}>
                  <MarkdownBaseDirContext.Provider value={markdownBaseDirs}>
                    <MarkdownContent content={activeBuffer ?? ''} />
                  </MarkdownBaseDirContext.Provider>
                </MarkdownRemoteContext.Provider>
              </div>
            ) : (
              <React.Suspense fallback={<div className="editor-loading" />}>
                <MonacoEditor
                  key={activeFilePath}
                  height="100%"
                  language={currentLanguage}
                  value={activeBuffer}
                  onChange={handleEditorChange}
                  theme="vs-dark"
                  options={{
                    fontSize: 13,
                    minimap: { enabled: true },
                    scrollBeyondLastLine: false,
                    padding: { bottom: editorBottomPadding },
                    automaticLayout: true,
                    tabSize: 2,
                    wordWrap: 'on',
                    readOnly: isRemoteFile,
                  }}
                />
              </React.Suspense>
            )}

            {isMarkdownFile && !activeFile.preview && (
              <div className="markdown-view-toggle" role="tablist" aria-label="Markdown view">
                <button
                  type="button"
                  role="tab"
                  aria-selected={markdownView === 'preview'}
                  aria-label="Preview Markdown"
                  title="Preview Markdown"
                  className={markdownView === 'preview' ? 'active' : ''}
                  onClick={() => setMarkdownView('preview')}
                >
                  <Eye size={15} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={markdownView === 'code'}
                  aria-label="Show Markdown source"
                  title="Show Markdown source"
                  className={markdownView === 'code' ? 'active' : ''}
                  onClick={() => setMarkdownView('code')}
                >
                  <Code2 size={15} aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="empty-state">
          <FileText size={42} className="opacity-30" />
          <div>Open a file from the explorer</div>
          <div className="text-xs mt-1 text-[#555]">VSCode-powered editor (Monaco)</div>
        </div>
      )}
    </div>
  );
});
