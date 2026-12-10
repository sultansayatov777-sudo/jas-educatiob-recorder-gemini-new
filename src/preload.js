'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (s) => ipcRenderer.invoke('settings:set', s),
  chooseDir: () => ipcRenderer.invoke('dialog:chooseDir'),
  permissions: () => ipcRenderer.invoke('perm:status'),
  openMacPrivacy: (what) => ipcRenderer.invoke('perm:openMac', what),
  startSession: (p) => ipcRenderer.invoke('session:start', p),
  sendSegment: (p) => ipcRenderer.invoke('session:segment', p),
  stopSession: (p) => ipcRenderer.invoke('session:stop', p),
  openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
  onTranscript: (cb) => ipcRenderer.on('transcript:update', (_e, d) => cb(d)),
  onStatus: (cb) => ipcRenderer.on('session:status', (_e, d) => cb(d)),
  onError: (cb) => ipcRenderer.on('session:error', (_e, d) => cb(d)),
});
