'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getPathForFile: (file) => webUtils.getPathForFile(file),
  listDisplayRegions: () => ipcRenderer.invoke('displays:layout'),
  describeDisplayLayout: () => ipcRenderer.invoke('displays:describe'),
  matchDisplayRegion: (canvas) => ipcRenderer.invoke('displays:match', canvas),
  openStream: (source) => ipcRenderer.invoke('streams:open', source),
  listProjects: () => ipcRenderer.invoke('projects:list'),
  getActiveProject: () => ipcRenderer.invoke('projects:active'),
  loadProject: (id) => ipcRenderer.invoke('projects:load', id),
  createProject: (opts) => ipcRenderer.invoke('projects:create', opts),
  saveProject: (project) => ipcRenderer.invoke('projects:save', project),
  setActiveProject: (id, transition) => ipcRenderer.invoke('projects:setActive', id, transition),
  listTransitions: () => ipcRenderer.invoke('transitions:list'),
  getTransitionSetting: () => ipcRenderer.invoke('settings:getTransition'),
  setTransitionSetting: (t) => ipcRenderer.invoke('settings:setTransition', t),
  openMediaDialog: (type) => ipcRenderer.invoke('dialog:openMedia', type),
  getWebInfo: () => ipcRenderer.invoke('web:info'),
  setWebPort: (port) => ipcRenderer.invoke('web:setPort', port),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  quit: () => ipcRenderer.send('app:quit'),
  openEditor: () => ipcRenderer.send('editor:open'),
  onProjectChanged: (callback) =>
    ipcRenderer.on('project:changed', (_event, data) => callback(data)),
  onOpenWebSettings: (callback) => ipcRenderer.on('editor:openWebSettings', () => callback()),
});
