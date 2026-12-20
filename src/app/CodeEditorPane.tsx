import { editFile, editorText, flushEditorBuffers, saveEditorFile } from './editorSession';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Code2, Eye, FileText, Monitor, RefreshCw } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useOrionStore } from '../store';
import {
  codeFilePreviewSrc,
  isPdfFilePath,
  isRasterImageFilePath,
  isVideoFilePath,
  monacoModelMatchesPath,
  monacoModelUriForPath,
  selectOpenFilePaths,
  textPreviewFormat,
} from './codeFiles';
import { buildHtmlPreviewDocument, VISUAL_SANDBOX } from './visualDocument';
import { useImageLightbox } from './imageLightbox';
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

const ImagePreview = ({ src, name }: { src: string; name: string }) => {
  const [failed, setFailed] = useState(false);
  return (
    <div className="flex h-full items-center justify-center bg-black/20 p-6" role="region" aria-label="Image preview">
      {failed ? (
        <div className="text-sm text-[var(--text-muted)]" role="alert">
          This image could not be loaded. The file may be missing or damaged.
        </div>
      ) : (
        <button
          type="button"
          className="flex h-full w-full cursor-zoom-in items-center justify-center"
          aria-label={`Enlarge ${name}`}
          onClick={() => useImageLightbox.getState().open([{ src, alt: name }], 0)}
        >
          <img className="max-h-full max-w-full object-contain" src={src} alt={name} onError={() => setFailed(true)} />
        </button>
      )}
    </div>
  );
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
  const openFilePaths = useOrionStore(useShallow(selectOpenFilePaths));
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const monacoEditorRef = useRef<{ getModel: () => { uri?: { toString: () => string } } | null } | null>(null);
  const monacoApiRef = useRef<{
    Uri: { parse: (value: string) => { toString: () => string } };
    editor: { getModel: (uri: unknown) => { dispose: () => void } | null };
  } | null>(null);
  const trackedModelPathsRef = useRef<Set<string>>(new Set());
  const activeFilePathRef = useRef<string | null>(activeFilePath);
  const activeFileRemoteRef = useRef<boolean>(Boolean(activeFile?.remote));
  activeFilePathRef.current = activeFilePath;
  activeFileRemoteRef.current = Boolean(activeFile?.remote);
  const [editorBottomPadding, setEditorBottomPadding] = useState(280);
  const [textViews, setTextViews] = useState<Record<string, 'code' | 'preview'>>({});
  const [refreshingRemote, setRefreshingRemote] = useState(false);

  useEffect(() => () => flushEditorBuffers(), [activeFilePath]);

  // Dispose any remaining tracked Monaco ITextModels when the pane unmounts so
  // switching away from the Code tab cannot leave stale models behind.
  useEffect(
    () => () => {
      flushEditorBuffers();
      const monacoApi = monacoApiRef.current;
      if (monacoApi) {
        for (const trackedPath of trackedModelPathsRef.current) {
          try {
            const uri = monacoApi.Uri.parse(monacoModelUriForPath(trackedPath));
            monacoApi.editor.getModel(uri)?.dispose();
          } catch {}
        }
      }
      trackedModelPathsRef.current.clear();
    },
    []
  );

  // Dispose Monaco ITextModels for tabs that were closed from openFiles so
  // switching/closing tabs neither leaks models nor resurrects discarded edits.
  useEffect(() => {
    const monacoApi = monacoApiRef.current;
    const openSet = new Set(openFilePaths);
    if (activeFilePath) trackedModelPathsRef.current.add(activeFilePath);
    if (monacoApi) {
      for (const trackedPath of trackedModelPathsRef.current) {
        if (openSet.has(trackedPath)) continue;
        trackedModelPathsRef.current.delete(trackedPath);
        try {
          const uri = monacoApi.Uri.parse(monacoModelUriForPath(trackedPath));
          monacoApi.editor.getModel(uri)?.dispose();
        } catch {}
      }
    }
  }, [openFilePaths, activeFilePath]);

  const handleEditorMount = useCallback((editor: unknown, monacoApi: unknown) => {
    monacoEditorRef.current = editor as typeof monacoEditorRef.current;
    monacoApiRef.current = monacoApi as typeof monacoApiRef.current;
    if (activeFilePathRef.current) {
      trackedModelPathsRef.current.add(activeFilePathRef.current);
    }
  }, []);

  useEffect(() => {
    const editorContainer = editorContainerRef.current;
    if (!editorContainer) return undefined;

    let rafId = 0;
    const updatePadding = () => {
      // Quantize to 16px steps so resizing does not re-render CodeEditorPane
      // on every single pixel change.
      const nextPadding = Math.round((editorContainer.clientHeight * 0.5) / 16) * 16;
      if (nextPadding > 0) setEditorBottomPadding((prev) => (prev === nextPadding ? prev : nextPadding));
    };

    updatePadding();
    const resizeObserver = new ResizeObserver(() => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        updatePadding();
      });
    });
    resizeObserver.observe(editorContainer);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
    };
  }, []);

  const monacoOptions = useMemo(
    () => ({
      fontSize: 13,
      minimap: { enabled: true },
      scrollBeyondLastLine: false,
      padding: { bottom: editorBottomPadding },
      automaticLayout: true,
      tabSize: 2,
      wordWrap: 'on' as const,
      readOnly: Boolean(activeFile?.remote),
    }),
    [editorBottomPadding, activeFile?.remote]
  );

  // Stable callback reading refs updated during render: prevents @monaco-editor/react's
  // readOnly setValue() effect from invoking a stale closure for the previous tab
  // when switching from a writable local file to a read-only remote file.
  const handleEditorChange = useCallback((value: string | undefined) => {
    const currentPath = activeFilePathRef.current;
    if (!currentPath || value === undefined || activeFileRemoteRef.current) return;
    const actualUri = monacoEditorRef.current?.getModel()?.uri?.toString?.();
    if (!monacoModelMatchesPath(actualUri, currentPath, monacoApiRef.current?.Uri)) return;
    editFile(currentPath, value);
  }, []);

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
  const format = textPreviewFormat(activeFilePath);
  const isPdfFile = isPdfFilePath(activeFilePath);
  const isRasterImage = isRasterImageFilePath(activeFilePath);
  const isVideoFile = isVideoFilePath(activeFilePath);
  const isRemoteFile = Boolean(activeFile?.remote);
  // Running inline HTML scripts requires choosing Preview, even for remote files.
  const previewByDefault = format === 'SVG' || (isRemoteFile && format === 'Markdown');
  const textView = activeFilePath
    ? (textViews[activeFilePath] ?? (previewByDefault ? 'preview' : 'code'))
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
  const previewSrc = previewFilePath && (isPdfFile || isVideoFile || isRasterImage)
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

  const setTextView = useCallback(
    (view: 'code' | 'preview') => {
      if (!activeFilePath) return;
      setTextViews((current) =>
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
            ) : isRasterImage || (format === 'SVG' && textView === 'preview') ? (
              <ImagePreview
                key={`${activeFilePath}:${activeFile.diskRevision ?? 0}`}
                src={isRasterImage ? previewSrc : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(activeBuffer ?? '')}`}
                name={activeFilePath.split(/[\\/]/).pop() ?? 'Image preview'}
              />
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
            ) : format === 'HTML' && textView === 'preview' ? (
              <iframe
                key={activeFilePath}
                className="block h-full w-full border-0 bg-white"
                title="HTML preview"
                sandbox={VISUAL_SANDBOX}
                referrerPolicy="no-referrer"
                srcDoc={buildHtmlPreviewDocument(activeBuffer ?? '')}
              />
            ) : format === 'Markdown' && textView === 'preview' ? (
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
                  path={activeFilePath ? monacoModelUriForPath(activeFilePath) : undefined}
                  keepCurrentModel={false}
                  onMount={handleEditorMount}
                  height="100%"
                  language={currentLanguage}
                  value={activeBuffer}
                  onChange={handleEditorChange}
                  theme="vs-dark"
                  options={monacoOptions}
                />
              </React.Suspense>
            )}

            {format && !activeFile.preview && (
              <div className="editor-view-toggle" role="tablist" aria-label={`${format} view`}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={textView === 'preview'}
                  aria-label={`Preview ${format}`}
                  title={`Preview ${format}`}
                  className={textView === 'preview' ? 'active' : ''}
                  onClick={() => setTextView('preview')}
                >
                  <Eye size={15} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={textView === 'code'}
                  aria-label={`Show ${format} source`}
                  title={`Show ${format} source`}
                  className={textView === 'code' ? 'active' : ''}
                  onClick={() => setTextView('code')}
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
