// Outside the persisted store: reporting an I/O failure must never enqueue
// another save. A subscription to a single thread's error stays cheap.
const initial = {
  historyUnavailable: false,
  settingsUnavailable: false,
  threadSaveFailed: false,
  settingsSaveFailed: false,
  journalFailed: false,
  retrying: false,
};
let state = initial;
const unreadable = new Set<string>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
export const getStorageHealth = () => state;
export const subscribeStorageHealth = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export const updateStorageHealth = (patch: Partial<typeof initial>) => {
  if (Object.keys(patch).every((key) => state[key as keyof typeof initial] === patch[key as keyof typeof initial])) return;
  state = { ...state, ...patch };
  notify();
};
export const threadLoadFailed = (id: string) => unreadable.has(id);
export const markThreadLoadFailed = (id: string, failed: boolean) => {
  if (unreadable.has(id) === failed) return;
  if (failed) unreadable.add(id);
  else unreadable.delete(id);
  notify();
};
export const resetStorageHealth = () => {
  unreadable.clear();
  state = initial;
  notify();
};
