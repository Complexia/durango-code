import { useLayoutEffect, useRef, useState } from 'react';
import { useOrionStore } from '../../store';
import {
  instructionRequest,
  mergeInstructions,
  selectInstructionProfile,
  stageInstructionWrite,
} from '../instructionSync';

export function useInstructionSync(owner: string | null, editing: boolean) {
  const [error, setError] = useState(false);
  const refreshNow = useRef<(() => void) | null>(null);
  const editingRef = useRef(editing);
  useLayoutEffect(() => {
    editingRef.current = editing;
    if (editing) refreshNow.current?.();
  }, [editing]);
  useLayoutEffect(() => {
    if (owner === null) return;
    useOrionStore.setState((state) => selectInstructionProfile(state, owner));
    setError(false);
    if (!owner || !window.orion?.syncInstructions) return;
    let stopped = false;
    let busy = false;
    let lastAttempt = 0;
    let timer: ReturnType<typeof setTimeout>;
    const current = () => useOrionStore.getState().instructionsSettings;
    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(run, delay);
    };
    const run = async () => {
      if (stopped || busy) return;
      busy = true;
      lastAttempt = Date.now();
      const request = instructionRequest(current());
      let delay = editingRef.current ? 15000 : 120000;
      try {
        if (request.fields) {
          const staged = stageInstructionWrite(current(), request.fields);
          if (staged !== current()) useOrionStore.setState({ instructionsSettings: staged });
        }
        const result = await window.orion.syncInstructions(owner, request);
        if (stopped) return;
        const settings = current();
        if (!Number.isSafeInteger(result.revision) || result.revision < request.revision) throw new Error();
        if (result.saved && request.fields) {
          // Acknowledge only the submitted snapshot. Preserve edits made in flight.
          useOrionStore.setState({
            instructionsSettings: {
              ...settings,
              sync: {
                revision: result.revision,
                fields: request.fields,
                conflicts: settings.sync?.conflicts ?? [],
              },
            },
          });
        } else if (result.fields) {
          useOrionStore.setState({
            instructionsSettings: mergeInstructions(settings, {
              revision: result.revision,
              fields: result.fields,
            }),
          });
        } else if (request.fields || result.revision !== request.revision) throw new Error();
        setError(false);
        if (instructionRequest(current()).fields) delay = 750;
      } catch {
        if (!stopped) setError(true);
        delay = 30000;
      } finally {
        busy = false;
        if (!stopped) schedule(delay);
      }
    };
    const unsubscribe = useOrionStore.subscribe((state, prior) => {
      if (
        !busy &&
        state.instructionsSettings !== prior.instructionsSettings &&
        instructionRequest(state.instructionsSettings).fields
      )
        schedule(750);
    });
    const refresh = () => {
      if (Date.now() - lastAttempt > 10000) void run();
    };
    refreshNow.current = run;
    window.addEventListener('online', run);
    window.addEventListener('focus', refresh);
    void run();
    return () => {
      stopped = true;
      clearTimeout(timer);
      unsubscribe();
      refreshNow.current = null;
      window.removeEventListener('online', run);
      window.removeEventListener('focus', refresh);
    };
  }, [owner]);
  return error;
}
