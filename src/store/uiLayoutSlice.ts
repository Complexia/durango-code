import type { OrionSliceCreator, OrionState } from './types';
import { threadsWithOpenedSeen } from './defaults';

export type UiLayoutSlice = Pick<
  OrionState,
  | 'activeTab'
  | 'settingsOpen'
  | 'workspacePath'
  | 'openFiles'
  | 'activeFilePath'
  | 'setActiveTab'
  | 'setSettingsOpen'
  | 'setWorkspacePath'
  | 'openFile'
  | 'closeFile'
  | 'setActiveFile'
  | 'updateOpenFileContent'
  | 'markFileSaved'
  | 'refreshOpenFileFromDisk'
  | 'closeAllFiles'
>;

export const createUiLayoutSlice: OrionSliceCreator<UiLayoutSlice> = (set, get) => ({
  activeTab: 'agents',
  settingsOpen: false,
  workspacePath: null,
  openFiles: [],
  activeFilePath: null,

  setActiveTab: (tab) =>
    set((state) => ({
      activeTab: tab,
      // Returning from Code reveals every pane without selecting its row
      // again, so each visible transcript counts as opened.
      threads:
        tab === 'agents' && !state.settingsOpen
          ? threadsWithOpenedSeen(state, state.paneThreadIds)
          : state.threads,
    })),

  setSettingsOpen: (open) =>
    set((state) => ({
      settingsOpen: open,
      // Leaving Settings reveals the panes again. Any completion markers
      // collected while it covered the agents panel have now been seen.
      threads:
        !open && state.activeTab === 'agents'
          ? threadsWithOpenedSeen(state, state.paneThreadIds)
          : state.threads,
    })),

  setWorkspacePath: (path) => set({ workspacePath: path }),

  openFile: (path, content, options) => {
    // A tab without a path can never be rendered, closed, or saved — refuse
    // it here rather than letting it break the whole editor.
    if (!path) return;
    const remote = options?.remote;
    const existing = get().openFiles.find((f) => f.path === path);
    if (existing) {
      if (!existing.isDirty && (remote || existing.content !== content || existing.preview !== options?.preview)) {
        set((state) => ({
          openFiles: state.openFiles.map((candidate) =>
            candidate.path === path
              ? {
                  ...candidate,
                  content,
                  preview: options?.preview,
                  isDirty: false,
                  remote,
                  diskRevision: (candidate.diskRevision ?? 0) + 1,
                }
              : candidate
          ),
          activeFilePath: path,
        }));
        return;
      }
      set({ activeFilePath: path });
      return;
    }
    set((state) => ({
      openFiles: [
        ...state.openFiles,
        { path, content, isDirty: false, diskRevision: 0, ...(options?.preview ? { preview: options.preview } : {}), ...(remote ? { remote } : {}) },
      ],
      activeFilePath: path,
    }));
  },

  closeFile: (path) => {
    set((state) => {
      const newFiles = state.openFiles.filter((f) => f.path !== path);
      let newActive = state.activeFilePath;
      if (state.activeFilePath === path) {
        newActive = newFiles.length > 0 ? newFiles[newFiles.length - 1].path : null;
      }
      return { openFiles: newFiles, activeFilePath: newActive };
    });
  },

  setActiveFile: (path) => set({ activeFilePath: path }),

  updateOpenFileContent: (path, content) =>
    set((state) => {
      const file = state.openFiles.find((candidate) => candidate.path === path);
      if (!file || file.remote || file.preview || (file.isDirty && file.content === content)) return state;
      return {
        openFiles: state.openFiles.map((candidate) =>
          candidate.path === path ? { ...candidate, savedContent: candidate.savedContent ?? candidate.content, content, isDirty: true } : candidate
        ),
      };
    }),

  markFileSaved: (path, content, latest) =>
    set((state) => {
      const file = state.openFiles.find((candidate) => candidate.path === path);
      if (!file) return state;
      const nextContent = content ?? file.content;
      const changed = latest !== undefined && latest !== nextContent;
      if (!changed && !file.isDirty && file.content === nextContent) return state;
      return {
        openFiles: state.openFiles.map((candidate) =>
          candidate.path === path
            ? { ...candidate, content: latest ?? nextContent, isDirty: changed, savedContent: changed ? nextContent : undefined }
            : candidate
        ),
      };
    }),

  refreshOpenFileFromDisk: (path, content, preview) =>
    set((state) => {
      const file = state.openFiles.find((candidate) => candidate.path === path);
      // External writes may refresh clean tabs, but must never replace an
      // unsaved Monaco buffer.
      if (!file || file.isDirty) return state;
      return {
        openFiles: state.openFiles.map((candidate) =>
          candidate.path === path
            ? {
                ...candidate,
                content: content ?? candidate.content,
                preview,
                diskRevision: (candidate.diskRevision ?? 0) + 1,
              }
            : candidate
        ),
      };
    }),

  closeAllFiles: () => set({ openFiles: [], activeFilePath: null }),
});
