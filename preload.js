'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Minimal, validated bridge between the renderer and the native desktop shell.
contextBridge.exposeInMainWorld('JSDesktop', {
    isDesktop: true,
    getVersion: () => ipcRenderer.invoke('app:version'),
    getBridgeInfo: () => ipcRenderer.invoke('bridge:info'),
    discoverBridges: () => ipcRenderer.invoke('bridge:discover'),
    checkForUpdates: () => ipcRenderer.invoke('updates:check'),
    installUpdate: () => ipcRenderer.invoke('updates:install'),
    onUpdateStatus: (cb) => {
        if (typeof cb !== 'function') return;
        ipcRenderer.on('update:status', (_event, status) => cb(status));
    },
    saveBackup: (filename, content) => ipcRenderer.invoke('backup:save', { filename, content }),
    pickBackup: () => ipcRenderer.invoke('backup:open'),
    openExternal: (url) => ipcRenderer.invoke('app:open-external', url)
});
