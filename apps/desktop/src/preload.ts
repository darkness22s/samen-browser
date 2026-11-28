// Exposes window.samen to the page. Every call is an IPC round trip to the main process,
// which owns the daemon connection. The page never sees the daemon token.
import { contextBridge, ipcRenderer } from 'electron';
import type { SamenApi, SamenEvent } from './renderer/shared';

type Reply = { ok: true; value: unknown } | { ok: false; error: string };

async function call<T>(name: string, ...args: unknown[]): Promise<T> {
  const reply = (await ipcRenderer.invoke(`samen:${name}`, ...args)) as Reply;
  if (!reply.ok) throw new Error(reply.error);
  return reply.value as T;
}

const listeners = new Set<(e: SamenEvent) => void>();
ipcRenderer.on('samen:event', (_e, event: SamenEvent) => {
  for (const l of listeners) l(event);
});

const api: SamenApi = {
  listBoxes: () => call('listBoxes'),
  createBox: (o) => call('createBox', o),
  closeBox: (id) => call('closeBox', id),
  action: (id, action, args) => call('action', id, action, args),
  getSettings: () => call('getSettings'),
  updateSettings: (p) => call('updateSettings', p),
  listCredentials: () => call('listCredentials'),
  addCredential: (c) => call('addCredential', c),
  updateCredential: (id, c) => call('updateCredential', id, c),
  deleteCredential: (id) => call('deleteCredential', id),
  listProfiles: () => call('listProfiles'),
  deleteProfile: (name) => call('deleteProfile', name),
  subscribeFrames: (boxId) => ipcRenderer.send('samen:subscribeFrames', boxId),
  unsubscribeFrames: (boxId) => ipcRenderer.send('samen:unsubscribeFrames', boxId),
  onEvent(cb) {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
  getMcpConfig: () => call('getMcpConfig'),
  daemonInfo: () => call('daemonInfo'),
  getLogs: (id) => call('getLogs', id),
  setTitleBarTheme: (theme) => ipcRenderer.send('samen:setTitleBarTheme', theme),
};

contextBridge.exposeInMainWorld('samen', api);

// Lets the stylesheet pick the platform's window-controls geometry (it differs per OS).
window.addEventListener('DOMContentLoaded', () => {
  document.documentElement.dataset.platform = process.platform;
});
