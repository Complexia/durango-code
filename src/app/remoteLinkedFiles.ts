import { toast } from 'sonner';
import { type OpenFileRemote, useOrionStore } from '../store';
import { remoteFileTabKey } from './codeFiles';

export type RemoteLinkedFileTarget = {
  machineId: string;
  machineName: string;
  threadId?: string;
  projectId?: string;
};

/**
 * Fetches a linked file on demand from a paired remote host (over LAN or
 * Durango Relay) and opens it as a read-only remote tab in the Code view.
 */
export const openRemoteLinkedFileInCode = async ({
  target,
  href,
  baseDirs = [],
  switchToCode = true,
}: {
  target: RemoteLinkedFileTarget;
  href: string;
  baseDirs?: string[];
  switchToCode?: boolean;
}): Promise<boolean> => {
  if (!window.orion?.remoteFetchLinkedFile) {
    toast.error('Opening linked files from remote machines is unavailable.');
    return false;
  }

  let loadingToastId: string | number | undefined;
  const loadingTimer = window.setTimeout(() => {
    loadingToastId = toast.loading(`Loading file from ${target.machineName}…`);
  }, 300);

  try {
    const result = await window.orion.remoteFetchLinkedFile({
      machineId: target.machineId,
      href,
      ...(target.threadId ? { threadId: target.threadId } : {}),
      ...(target.projectId ? { projectId: target.projectId } : {}),
      ...(baseDirs.length ? { baseDirs } : {}),
    });
    if (!result.ok || !result.path || result.content === undefined) {
      toast.error(result.error ?? `Could not open the linked file from ${target.machineName}.`);
      return false;
    }

    const remote: OpenFileRemote = {
      machineId: target.machineId,
      machineName: target.machineName,
      hostPath: result.path,
      ...(result.localPreviewPath ? { localPreviewPath: result.localPreviewPath } : {}),
    };
    const tabKey = remoteFileTabKey(target.machineId, result.path);
    const store = useOrionStore.getState();
    store.openFile(tabKey, result.content, { remote });
    if (switchToCode) {
      store.setSettingsOpen(false);
      store.setActiveTab('code');
    }
    return true;
  } catch {
    toast.error(`Could not open the linked file from ${target.machineName}.`);
    return false;
  } finally {
    window.clearTimeout(loadingTimer);
    if (loadingToastId !== undefined) toast.dismiss(loadingToastId);
  }
};
