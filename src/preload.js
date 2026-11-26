'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);
const EVENTS = ['tunnel:state', 'tunnel:log', 'toast', 'navigate', 'update:state'];

contextBridge.exposeInMainWorld('api', {
  info: () => invoke('app:info'),

  listTunnels: () => invoke('tunnels:list'),
  saveTunnel: (config, secrets) => invoke('tunnels:save', { config, secrets }),
  duplicateTunnel: (id) => invoke('tunnels:duplicate', id),
  deleteTunnel: (id) => invoke('tunnels:delete', id),
  reorderTunnels: (ids) => invoke('tunnels:reorder', ids),
  connect: (id) => invoke('tunnels:connect', id),
  disconnect: (id) => invoke('tunnels:disconnect', id),
  connectAll: () => invoke('tunnels:connectAll'),
  disconnectAll: () => invoke('tunnels:disconnectAll'),
  states: () => invoke('tunnels:states'),
  logs: (id) => invoke('tunnels:logs', id),
  clearLogs: (id) => invoke('tunnels:clearLogs', id),
  testTunnel: (config, secrets) => invoke('tunnels:test', { config, secrets }),

  getSettings: () => invoke('settings:get'),
  setSettings: (patch) => invoke('settings:set', patch),

  knownHosts: () => invoke('knownHosts:list'),
  forgetHost: (key) => invoke('knownHosts:forget', key),

  updateStatus: () => invoke('update:status'),
  checkUpdates: () => invoke('update:check'),
  installUpdate: () => invoke('update:install'),
  downloadUpdate: () => invoke('update:download'),

  pickKey: () => invoke('dialog:pickKey'),
  exportConfig: () => invoke('config:export'),
  importConfig: () => invoke('config:import'),
  copy: (text) => invoke('clipboard:write', text),
  openDataDir: () => invoke('shell:openData'),

  on: (channel, cb) => {
    if (!EVENTS.includes(channel)) return () => {};
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});
