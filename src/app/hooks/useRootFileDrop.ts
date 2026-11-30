import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Thread } from '../../store';
import {
  getBotFileDropHandler,
  hasFileDrag,
  hasOpenModalDialog,
  resolveRootFileDropTarget,
  rootFileDropOverlayLabel,
  useBotFileDropHandler,
} from '../rootFileDrop';

export interface UseRootFileDropParams {
  settingsOpen: boolean;
  activeTab: 'agents' | 'code';
  botsTabOpen: boolean;
  sidebarV3View: 'bot' | 'thread' | 'projects' | 'project' | 'sweep';
  selectedThread: Thread | undefined;
  paneThreadIds: string[];
  isNativeSubagentThread: boolean;
  selectedThreadWorkspaceUnavailable: boolean;
  attachFilesToThread: (threadId: string, files: FileList | File[]) => Promise<unknown>;
}

export function useRootFileDrop({
  settingsOpen,
  activeTab,
  botsTabOpen,
  sidebarV3View,
  selectedThread,
  paneThreadIds,
  isNativeSubagentThread,
  selectedThreadWorkspaceUnavailable,
  attachFilesToThread,
}: UseRootFileDropParams) {
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepth = useRef(0);

  const botFileDropHandler = useBotFileDropHandler();
  const canAttachToVisibleThread =
    Boolean(selectedThread) &&
    (paneThreadIds.length === 0 || paneThreadIds.includes(selectedThread!.id)) &&
    !isNativeSubagentThread &&
    !selectedThreadWorkspaceUnavailable;

  const normalizedSidebarV3View = sidebarV3View === 'sweep' ? 'bot' : sidebarV3View;

  const resolveCurrentRootFileDropTarget = useCallback(
    () =>
      resolveRootFileDropTarget({
        settingsOpen,
        activeTab,
        botsTabOpen,
        sidebarV3View: normalizedSidebarV3View,
        hasModalOpen: hasOpenModalDialog(),
        canAttachToThread: canAttachToVisibleThread,
        hasBotDropHandler: Boolean(getBotFileDropHandler()),
      }),
    [activeTab, botsTabOpen, canAttachToVisibleThread, normalizedSidebarV3View, settingsOpen]
  );

  const rootFileDropTarget = resolveRootFileDropTarget({
    settingsOpen,
    activeTab,
    botsTabOpen,
    sidebarV3View: normalizedSidebarV3View,
    hasModalOpen: false,
    canAttachToThread: canAttachToVisibleThread,
    hasBotDropHandler: Boolean(botFileDropHandler),
  });
  const rootFileDropLabel = rootFileDropOverlayLabel(rootFileDropTarget, botFileDropHandler?.botName);

  useEffect(() => {
    if (!draggingFiles) return undefined;
    const clear = () => {
      dragDepth.current = 0;
      setDraggingFiles(false);
    };
    if (rootFileDropTarget === 'none' || hasOpenModalDialog()) {
      clear();
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') clear();
    };
    window.addEventListener('dragend', clear);
    window.addEventListener('blur', clear);
    window.addEventListener('pointermove', clear, true);
    window.addEventListener('mousedown', clear, true);
    window.addEventListener('keydown', onKeyDown, true);
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && document.body) {
      observer = new MutationObserver(() => {
        if (hasOpenModalDialog()) clear();
      });
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-modal', 'open'],
      });
    }
    return () => {
      window.removeEventListener('dragend', clear);
      window.removeEventListener('blur', clear);
      window.removeEventListener('pointermove', clear, true);
      window.removeEventListener('mousedown', clear, true);
      window.removeEventListener('keydown', onKeyDown, true);
      observer?.disconnect();
    };
  }, [draggingFiles, rootFileDropTarget]);

  const handleRootDragEnter = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!hasFileDrag(event.dataTransfer)) return;
      if (resolveCurrentRootFileDropTarget() === 'none') return;
      event.preventDefault();
      dragDepth.current += 1;
      setDraggingFiles(true);
    },
    [resolveCurrentRootFileDropTarget]
  );

  const handleRootDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!hasFileDrag(event.dataTransfer)) return;
      if (resolveCurrentRootFileDropTarget() === 'none') {
        if (dragDepth.current !== 0) {
          dragDepth.current = 0;
          setDraggingFiles(false);
        }
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    },
    [resolveCurrentRootFileDropTarget]
  );

  const handleRootDragLeave = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget as Node | null;
    if (!nextTarget || !event.currentTarget.contains(nextTarget)) {
      dragDepth.current = 0;
      setDraggingFiles(false);
      return;
    }
    if (!hasFileDrag(event.dataTransfer)) return;
    if (dragDepth.current === 0) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) {
      setDraggingFiles(false);
    }
  }, []);

  const handleRootDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!hasFileDrag(event.dataTransfer)) return;
      dragDepth.current = 0;
      setDraggingFiles(false);
      // Taken by a drop target of its own (a Needs you reply, or the bot composer itself).
      if (event.defaultPrevented) return;
      event.preventDefault();
      if (event.dataTransfer.files.length === 0) return;
      const target = resolveCurrentRootFileDropTarget();
      if (target === 'bot') {
        void getBotFileDropHandler()?.onDrop(event.dataTransfer.files);
        return;
      }
      if (target === 'thread' && selectedThread) {
        void attachFilesToThread(selectedThread.id, event.dataTransfer.files);
      }
    },
    [attachFilesToThread, resolveCurrentRootFileDropTarget, selectedThread]
  );

  return {
    draggingFiles,
    rootFileDropTarget,
    rootFileDropLabel,
    handleRootDragEnter,
    handleRootDragOver,
    handleRootDragLeave,
    handleRootDrop,
  };
}
