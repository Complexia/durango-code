import type { OrionSliceCreator, OrionState, Project } from './types';
import {
  findThread,
  NO_PROJECT_ID,
  NO_PROJECT_NAME,
  normalizeAntigravityScopeOverrides,
  panesAfterRemoval,
  pruneSavedViews,
} from './defaults';
import { pendingTranscriptOps } from './persistence';

export type ProjectsSlice = Pick<
  OrionState,
  | 'projects'
  | 'noProject'
  | 'selectedProjectId'
  | 'expandedProjects'
  | 'addProject'
  | 'setNoProjectPath'
  | 'removeProject'
  | 'renameProject'
  | 'setProjectAntigravityOverrides'
  | 'selectProject'
  | 'toggleProjectExpanded'
>;

export const createProjectsSlice: OrionSliceCreator<ProjectsSlice> = (set, get) => ({
  projects: [],
  noProject: null,
  selectedProjectId: null,
  expandedProjects: [],

  addProject: (project) => {
    const newProject: Project = {
      ...project,
      id: crypto.randomUUID(),
    };
    // Newest project first — adding a project means the user wants to
    // work in it now, so it should lead the sidebar.
    set((state) => ({
      projects: [newProject, ...state.projects],
      expandedProjects: [...state.expandedProjects, newProject.id],
      selectedProjectId: newProject.id,
    }));
    // Auto-set as workspace if none
    if (!get().workspacePath) {
      set({ workspacePath: newProject.path });
    }
    return newProject.id;
  },

  setNoProjectPath: (path) =>
    set((state) =>
      state.noProject?.path === path
        ? {}
        : { noProject: { id: NO_PROJECT_ID, name: NO_PROJECT_NAME, path } }
    ),

  removeProject: (id) => {
    set((state) => {
      const removedProject = state.projects.find((p) => p.id === id);
      const remainingProjects = state.projects.filter((p) => p.id !== id);
      const fallbackProject = remainingProjects[0] ?? null;
      const wasWorkspaceProject = removedProject?.path === state.workspacePath;
      // Saved views lose the threads that went with the project.
      const threads = state.threads.filter((thread) => thread.projectId !== id);
      const savedViews = pruneSavedViews(state.savedViews, threads);
      const removedThreadIds = state.threads
        .filter((thread) => thread.projectId === id && thread.id in state.composerDrafts)
        .map((thread) => thread.id);
      let transcripts = state.transcripts;
      for (const thread of state.threads) {
        if (thread.projectId !== id) continue;
        pendingTranscriptOps.delete(thread.id);
        if (!(thread.id in transcripts)) continue;
        if (transcripts === state.transcripts) transcripts = { ...state.transcripts };
        delete transcripts[thread.id];
      }
      const composerDrafts = removedThreadIds.length > 0 ? { ...state.composerDrafts } : state.composerDrafts;
      for (const threadId of removedThreadIds) delete composerDrafts[threadId];
      const panes = panesAfterRemoval(
        state,
        (paneId) => state.threads.find((thread) => thread.id === paneId)?.projectId === id
      );
      const focusedPaneThread = panes.selectedThreadId
        ? threads.find((thread) => thread.id === panes.selectedThreadId)
        : undefined;

      return {
        projects: remainingProjects,
        threads,
        transcripts,
        selectedProjectId:
          focusedPaneThread?.projectId ??
          (state.selectedProjectId === id ? fallbackProject?.id ?? null : state.selectedProjectId),
        // Panes showing threads from the removed project close; any others
        // stay open.
        ...panes,
        savedViews,
        activeSavedViewId: savedViews.some((view) => view.id === state.activeSavedViewId)
          ? state.activeSavedViewId
          : null,
        composerDrafts,
        expandedProjects: state.expandedProjects.filter((pid) => pid !== id),
        workspacePath: wasWorkspaceProject ? fallbackProject?.path ?? null : state.workspacePath,
        openFiles: wasWorkspaceProject ? [] : state.openFiles,
        activeFilePath: wasWorkspaceProject ? null : state.activeFilePath,
      };
    });
  },

  renameProject: (id, name) =>
    set((state) => ({
      projects: state.projects.map((p) => (p.id === id ? { ...p, name } : p)),
    })),

  setProjectAntigravityOverrides: (id, overrides) =>
    set((state) => {
      const normalized = normalizeAntigravityScopeOverrides(overrides);
      return {
        projects: state.projects.map((p) => {
          if (p.id !== id) return p;
          if (!normalized) {
            const { antigravityOverrides: _removed, ...rest } = p;
            return rest;
          }
          return { ...p, antigravityOverrides: normalized };
        }),
      };
    }),

  selectProject: (id) =>
    set((state) => {
      const selectedThread = findThread(state.threads, state.selectedThreadId);

      // Moving the shell to another project drops the thread view, split
      // and all — the same rule as before panes existed, keyed off the
      // focused one.
      const leavesThread = Boolean(selectedThread && selectedThread.projectId !== id);

      return {
        selectedProjectId: id,
        selectedThreadId: leavesThread ? null : state.selectedThreadId,
        paneThreadIds: leavesThread ? [] : state.paneThreadIds,
        // The split's saved view stays in the sidebar; it just stops
        // following the panes once they're gone.
        activeSavedViewId: leavesThread ? null : state.activeSavedViewId,
      };
    }),

  toggleProjectExpanded: (id) =>
    set((state) => ({
      expandedProjects: state.expandedProjects.includes(id)
        ? state.expandedProjects.filter((p) => p !== id)
        : [...state.expandedProjects, id],
    })),
});
