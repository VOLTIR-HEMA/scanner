'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Minimal, validated bridge between the small desktop control window and the background agent.
contextBridge.exposeInMainWorld('JSControl', {
    getState: () => ipcRenderer.invoke('control:get-state'),
    login: (phone, password) => ipcRenderer.invoke('auth:login', { phone: String(phone == null ? '' : phone), password: String(password == null ? '' : password) }),
    logout: () => ipcRenderer.invoke('auth:logout'),
    setChannel: (name, on) => ipcRenderer.invoke('channels:set', { name: String(name == null ? '' : name), on: !!on }),
    listPorts: () => ipcRenderer.invoke('bluetooth:list-ports'),
    setBluetoothPort: (port) => ipcRenderer.invoke('bluetooth:set-port', String(port == null ? '' : port)),
    reconnect: () => ipcRenderer.invoke('agent:reconnect'),
    setAutoLaunch: (on) => ipcRenderer.invoke('app:set-auto-launch', !!on),
    resize: (height) => ipcRenderer.invoke('window:resize', Number(height) || 560),
    closeWindow: () => ipcRenderer.invoke('window:close'),
    checkForUpdates: () => ipcRenderer.invoke('updates:check'),
    installUpdate: () => ipcRenderer.invoke('updates:install'),
    openExternal: (url) => ipcRenderer.invoke('app:open-external', String(url == null ? '' : url)),
    onState: (cb) => {
        if (typeof cb !== 'function') return;
        ipcRenderer.on('state', (_event, state) => cb(state));
    }
});
