import { useSyncExternalStore } from 'react';

const key = 'durango.steerByDefault';
const listeners = new Set<() => void>();
let enabled: boolean | undefined;

const parse = (value: string | null) => value !== 'false';

function read() {
  if (enabled === undefined) {
    try {
      enabled = parse(window.localStorage.getItem(key));
    } catch {
      enabled = true;
    }
  }
  return enabled;
}

const notify = () => listeners.forEach((listener) => listener());
const onStorage = (event: StorageEvent) => {
  if (event.key !== key && event.key !== null) return;
  enabled = parse(event.newValue);
  notify();
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener('storage', onStorage);
    enabled = undefined;
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener('storage', onStorage);
  };
}

export const getSteerByDefault = () => read();

export const useSteerByDefault = () => useSyncExternalStore(subscribe, read, () => true);

export function setSteerByDefault(value: boolean) {
  enabled = value;
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // A private window can still honor the choice for this session.
  }
  notify();
}
