import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { CompanionBridge, CompanionState } from './shared/companion';
import { IPC_CHANNELS } from './shared/ipc-contracts';

const companion: CompanionBridge = {
  action: (action) => ipcRenderer.send(IPC_CHANNELS.companion.action, action),
  layout: (layout) => ipcRenderer.send(IPC_CHANNELS.companion.layout, layout),
  get: () => ipcRenderer.invoke(IPC_CHANNELS.companion.get),
  sources: () => ipcRenderer.invoke(IPC_CHANNELS.companion.sources),
  onState: (callback) => {
    const listener = (_event: IpcRendererEvent, state: CompanionState) => callback(state);
    ipcRenderer.on(IPC_CHANNELS.companion.state, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.companion.state, listener);
  },
  onFocus: (callback) => {
    const listener = () => callback();
    ipcRenderer.on(IPC_CHANNELS.companion.focus, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.companion.focus, listener);
  },
};

contextBridge.exposeInMainWorld('companion', companion);
