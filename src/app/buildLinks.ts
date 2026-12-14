import { useEffect, useRef } from 'react';
import { toast } from 'sonner';
import { useOrionStore } from '../store';
import { confirmDialog } from './ConfirmDialog';
import { normalizeRepositoryPath } from './threadHelpers';

export function buildStudioUrl(id?: string) {
  return typeof id === 'string' && /^project_[a-z0-9]{20}$/.test(id) ? 'https://durango.sh/build/' + id : null;
}

type Options = {
  ready: boolean;
  userId: string | null;
  signIn: () => Promise<void>;
  guard: (action: string) => Promise<boolean>;
};

// Wait for hydration before changing the project list. Take each link only
// once, including when the desktop app was launched by the browser.
export function useBuildOpenLinks(options: Options) {
  const current = useRef(options);
  current.current = options;
  const opening = useRef(false);
  const signalled = useRef(false);
  useEffect(() => {
    const api = window.orion;
    if (!options.ready || !api?.onBuildOpenRequest) return;
    const take = async () => {
      if (!current.current.ready) return;
      if (opening.current) {
        signalled.current = true;
        return;
      }
      signalled.current = false;
      opening.current = true;
      let progress: string | number | undefined;
      try {
        const id = await api.takeBuildOpenRequest();
        if (!id) return;
        const { userId } = current.current;
        if (!userId) {
          await api.answerBuildOpenRequest(id, false);
          if (await confirmDialog({
            title: 'Sign in to open your Build project',
            description: 'Use your Durango account, then choose Open in Durango Code in Build again.',
            confirmLabel: 'Sign in', cancelLabel: 'Cancel', focusCancel: true, testId: 'build-sign-in',
          })) await current.current.signIn();
          return;
        }
        const accepted = await confirmDialog({
          title: 'Open a Build project in Code?',
          description: 'Code will check your access, then open your existing checkout or clone the default branch into your projects folder. Existing files and branches stay as they are. Only open projects you trust.',
          detail: id, confirmLabel: 'Open in Code', cancelLabel: 'Cancel', focusCancel: true, testId: 'build-open',
        });
        const available = () => current.current.ready && current.current.userId === userId;
        if (!accepted || !available()) {
          await api.answerBuildOpenRequest(id, false);
          if (accepted) toast.info('Your workspace changed. Open the project again from Build.');
          return;
        }
        progress = toast.loading('Opening your Build project…');
        const result = await api.answerBuildOpenRequest(id, true);
        if (!result.ok) {
          toast.error(result.error);
          return;
        }
        if (result.projectId !== id || !available()) return;
        const samePath = (other: string | null) => other && normalizeRepositoryPath(other) === normalizeRepositoryPath(result.path);
        if (!samePath(useOrionStore.getState().workspacePath)) {
          if (!(await current.current.guard('opening your Build project')) || !available()) return;
          useOrionStore.getState().closeAllFiles();
        }
        const state = useOrionStore.getState();
        const existing = state.projects.find((project) => samePath(project.path));
        const projectId = existing?.id ?? state.addProject({ name: result.name, path: result.path, buildProjectId: id });
        if (existing && existing.buildProjectId !== id) {
          useOrionStore.setState({
            projects: state.projects.map((project) => project.id === projectId ? { ...project, buildProjectId: id } : project),
          });
        }
        state.selectProject(projectId);
        state.setWorkspacePath(existing?.path ?? result.path);
        state.setSettingsOpen(false);
        state.setActiveTab('code');
        toast.success(result.reused ? 'Opened your existing checkout' : 'Cloned your Build project');
      } catch {
        toast.error('Couldn’t open that project. Try again from Durango Build.');
      } finally {
        opening.current = false;
        if (progress !== undefined) toast.dismiss(progress);
        // A second project can arrive during a clone or dirty-file prompt.
        if (signalled.current && current.current.ready) void take();
      }
    };
    const unsubscribe = api.onBuildOpenRequest(() => void take());
    void take();
    return unsubscribe;
  }, [options.ready]);
}
