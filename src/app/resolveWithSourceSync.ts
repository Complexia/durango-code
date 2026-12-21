import { toast } from 'sonner';
import type { HandoverSourceSync } from '../types';
import { confirmDialog } from './ConfirmDialog';

type ProjectResolution = {
  ok: boolean;
  projectId?: string;
  sourceSync?: HandoverSourceSync;
  cancelled?: boolean;
  error?: string;
};

// Retry only the project lookup/preflight. The caller still owns the single
// transfer or turn, including restoring its draft on cancellation.
export async function resolveWithSourceSync({
  localProject,
  machineName,
  resolve,
  isCurrent,
  handover,
}: {
  localProject: { name: string; path: string } | null;
  machineName: string;
  resolve: () => Promise<ProjectResolution> | undefined;
  isCurrent: () => boolean;
  handover: boolean;
}): Promise<ProjectResolution | undefined> {
  const result = await resolve();
  if (!localProject || !result?.sourceSync || result.ok) return result;
  const { sourceSync } = result;
  const cancelled = { ok: false, cancelled: true };
  if (!isCurrent()) return cancelled;
  const action = handover ? `hand this thread over to ${machineName}` : `start this thread on ${machineName}`;
  const sync = sourceSync.initialCommit
    ? 'set up Git, make an initial commit of all non-ignored files and sync it'
    : 'sync all local branches and their history';
  const confirmed = await confirmDialog({
    title: 'Sync with Durango Source?',
    description: `${localProject.name} isn’t on ${machineName} or Durango Source yet.\n\nDurango Code will ${sync} to a new private repository, then ${action}.`,
    detail: sourceSync.root,
    confirmLabel: handover ? 'Sync and hand over' : 'Sync and start',
    focusCancel: true,
    testId: 'handover-source-sync',
  });
  if (!confirmed || !isCurrent()) return cancelled;

  const progress = toast.loading(`Syncing ${localProject.name} with Durango Source…`);
  try {
    const published = await window.orion?.publishToCloud({
      projectPath: localProject.path,
      handoverSync: sourceSync,
    });
    if (!published?.ok) return { ok: false, error: published?.error ?? 'Could not sync with Durango Source.' };
  } finally {
    toast.dismiss(progress);
  }
  if (!isCurrent()) return cancelled;
  const retried = await resolve();
  return isCurrent() ? retried : cancelled;
}
