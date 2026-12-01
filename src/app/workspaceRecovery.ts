import { findProjectById, isNoProjectId, type Project, type Thread } from '../store';

export type InitialWorkspaceRecoveryPlan = {
  missingProjectPaths: string[];
  workspacePath?: string | null;
  selectedProjectId?: string | null;
  threadPatch?: {
    threadId: string;
    patch: Partial<Pick<Thread, 'projectId' | 'durangoWorkspace'>>;
  };
};

export const isMissingWorkspaceError = (error: string | null | undefined): boolean =>
  typeof error === 'string' && /workspace no longer exists:/i.test(error);

export const collectInitialWorkspacePaths = ({
  projects,
  workspacePath,
  selectedThread,
}: {
  projects: Project[];
  workspacePath: string | null;
  selectedThread: Thread | null | undefined;
}): string[] => {
  const paths = new Set<string>();
  if (typeof workspacePath === 'string' && workspacePath.trim()) paths.add(workspacePath);
  for (const project of projects) {
    if (typeof project?.path === 'string' && project.path.trim()) paths.add(project.path);
  }
  const workingDir = selectedThread?.durangoWorkspace?.workingDir;
  if (typeof workingDir === 'string' && workingDir.trim()) paths.add(workingDir);
  return [...paths];
};

const isUntouchedLocalThread = (thread: Thread | null | undefined): thread is Thread =>
  Boolean(
    thread &&
      thread.summary.messageCount === 0 &&
      thread.status !== 'running' &&
      !thread.remote?.threadId &&
      !thread.parentThreadId &&
      !thread.subagent &&
      !Object.values(thread.agentSessionIds ?? {}).some(Boolean)
  );

/**
 * Reconciles hydrated workspace/project/thread selection against which
 * directories actually exist on disk. Only untouched empty threads are
 * automatically rebound; threads with history are left alone so we never
 * silently move an existing conversation to a different directory.
 */
export const planInitialWorkspaceRecovery = ({
  projects,
  noProject,
  workspacePath,
  selectedProjectId,
  selectedThread,
  existingDirs,
}: {
  projects: Project[];
  noProject: Project | null;
  workspacePath: string | null;
  selectedProjectId: string | null;
  selectedThread: Thread | null | undefined;
  existingDirs: Record<string, boolean>;
}): InitialWorkspaceRecoveryPlan => {
  const missingProjectPaths = projects
    .filter((project) => existingDirs[project.path] === false)
    .map((project) => project.path);
  const missingSet = new Set(missingProjectPaths);
  const firstExistingProject = projects.find((project) => !missingSet.has(project.path)) ?? null;
  const fallbackProject = firstExistingProject ?? noProject ?? null;

  const plan: InitialWorkspaceRecoveryPlan = { missingProjectPaths };

  if (workspacePath && existingDirs[workspacePath] === false) {
    plan.workspacePath = firstExistingProject?.path ?? null;
  } else if (!workspacePath && firstExistingProject) {
    plan.workspacePath = firstExistingProject.path;
  }

  if (selectedProjectId && !isNoProjectId(selectedProjectId)) {
    const selected = projects.find((project) => project.id === selectedProjectId);
    if (!selected || missingSet.has(selected.path)) {
      if (fallbackProject && fallbackProject.id !== selectedProjectId) {
        plan.selectedProjectId = fallbackProject.id;
      } else if (!fallbackProject) {
        plan.selectedProjectId = null;
      }
    }
  }

  if (isUntouchedLocalThread(selectedThread)) {
    const threadProject = findProjectById({ projects, noProject }, selectedThread.projectId) ?? null;
    const wsDir = selectedThread.durangoWorkspace?.workingDir;
    const wsMissing = Boolean(wsDir && existingDirs[wsDir] === false);
    const projectMissing =
      !threadProject || (!isNoProjectId(threadProject.id) && missingSet.has(threadProject.path));

    if (wsMissing) {
      if (!projectMissing) {
        plan.threadPatch = {
          threadId: selectedThread.id,
          patch: { durangoWorkspace: undefined },
        };
      } else if (fallbackProject) {
        plan.threadPatch = {
          threadId: selectedThread.id,
          patch: { projectId: fallbackProject.id, durangoWorkspace: undefined },
        };
        plan.selectedProjectId = fallbackProject.id;
      }
    } else if (!wsDir && projectMissing && fallbackProject && fallbackProject.id !== selectedThread.projectId) {
      plan.threadPatch = {
        threadId: selectedThread.id,
        patch: { projectId: fallbackProject.id },
      };
      plan.selectedProjectId = fallbackProject.id;
    }
  }

  return plan;
};
