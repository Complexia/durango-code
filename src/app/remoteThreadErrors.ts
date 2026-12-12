import { create } from 'zustand';

type ReadFailure = {
  machineId: string;
  hostThreadId: string;
  message: string;
  retry: () => void;
};

// Read errors belong to open panes, never to a saved transcript or sidebar.
export const useRemoteReadFailures = create<ReadonlyMap<string, ReadFailure>>(() => new Map());

export const setRemoteReadFailure = (threadId: string, failure?: ReadFailure) => {
  const current = useRemoteReadFailures.getState();
  const previous = current.get(threadId);
  if (previous?.message === failure?.message && previous?.machineId === failure?.machineId &&
      previous?.hostThreadId === failure?.hostThreadId) return;
  const next = new Map(current);
  if (failure) next.set(threadId, failure);
  else next.delete(threadId);
  useRemoteReadFailures.setState(next, true);
};

export const remoteReadError = (error?: string) =>
  /too large to transfer safely/i.test(error ?? '')
    ? 'This thread exceeds the 64 MiB remote limit. Open it on the host or start a shorter thread there.'
    : error?.trim().slice(0, 500) || 'Check the connection to the host and try again.';
