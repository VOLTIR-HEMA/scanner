'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { createBridgeServer, discoverBridges } = require('./bridge/server');

const APP_ID = 'com.voltir.justscan';
const BRIDGE_BASE_PORT = parseInt(process.env.JUSTSCAN_BRIDGE_PORT || '8765', 10) || 8765;
const ALLOWED_EXTERNAL = /^https?:\/\//i;

let mainWindow = null;
let bridge = null;
let bridgeInfo = { running: false, port: BRIDGE_BASE_PORT, error: '' };

function log() {
    console.log.apply(console, ['[just-scan]'].concat(Array.prototype.slice.call(arguments)));
}

async function startBridge() {
    try {
        bridge = await createBridgeServer({
            port: BRIDGE_BASE_PORT,
            host: '0.0.0.0',
            serialPath: process.env.JUSTSCAN_SERIAL || '',
            baudRate: parseInt(process.env.JUSTSCAN_BAUD || '9600', 10) || 9600,
            keyboard: process.env.JUSTSCAN_KEYBOARD === '1',
            token: process.env.JUSTSCAN_TOKEN || '',
            logger: log
        });
        bridgeInfo = { running: true, port: bridge.port, error: '' };
        log('LAN bridge listening on port', bridge.port);
    } catch (e) {
        bridgeInfo = { running: false, port: BRIDGE_BASE_PORT, error: String((e && e.message) || e) };
        log('LAN bridge failed to start:', bridgeInfo.error);
    }
}

function stopBridge() {
    if (bridge) { try { bridge.close(); } catch (e) { /* ignore */ } bridge = null; }
}

function setupDevicePickers() {
    // Web Serial: let the user pick a COM port (works for USB and paired Bluetooth SPP ports).
    session.defaultSession.on('select-serial-port', (event, portList, webContents, callback) => {
        event.preventDefault();
        if (!portList || !portList.length) return callback('');
        const parent = BrowserWindow.fromWebContents(webContents) || mainWindow;
        const buttons = portList.map(p => (p.displayName || p.portName || p.portId) + (p.portName && p.displayName ? ' (' + p.portName + ')' : '')).concat('إلغاء');
        const idx = dialog.showMessageBoxSync(parent, { type: 'question', title: 'Just Scan — Serial', message: 'اختر منفذ Serial / Bluetooth SPP', buttons, cancelId: buttons.length - 1, noLink: true });
        callback(idx >= 0 && idx < portList.length ? portList[idx].portId : '');
    });
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 520,
        height: 900,
        minWidth: 380,
        minHeight: 600,
        title: 'Just Scan',
        backgroundColor: '#000000',
        icon: path.join(__dirname, 'build', 'icon.png'),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: true
        }
    });
    mainWindow.setMenuBarVisibility(false);

    // Bluetooth LE device picker for Web Bluetooth (BLE UART bridges).
    mainWindow.webContents.on('select-bluetooth-device', (event, deviceList, callback) => {
        event.preventDefault();
        if (!deviceList || !deviceList.length) return callback('');
        const buttons = deviceList.map(d => d.deviceName || d.deviceId).concat('إلغاء');
        const idx = dialog.showMessageBoxSync(mainWindow, { type: 'question', title: 'Just Scan — Bluetooth', message: 'اختر جهاز Bluetooth', buttons, cancelId: buttons.length - 1, noLink: true });
        callback(idx >= 0 && idx < deviceList.length ? deviceList[idx].deviceId : '');
    });

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (ALLOWED_EXTERNAL.test(url || '')) shell.openExternal(url);
        return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (event, url) => {
        if (!/^file:/i.test(url || '')) {
            event.preventDefault();
            if (ALLOWED_EXTERNAL.test(url || '')) shell.openExternal(url);
        }
    });
    mainWindow.on('closed', () => { mainWindow = null; });

    mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

function setupIpc() {
    ipcMain.handle('app:version', () => app.getVersion());
    ipcMain.handle('app:open-external', (_e, url) => {
        if (typeof url === 'string' && ALLOWED_EXTERNAL.test(url)) return shell.openExternal(url);
        return false;
    });
    ipcMain.handle('bridge:info', () => Object.assign({}, bridgeInfo, bridge && bridge.info ? bridge.info() : {}));
    ipcMain.handle('bridge:discover', async () => {
        try { return await discoverBridges(2500); } catch (e) { return []; }
    });

    ipcMain.handle('backup:save', async (_e, payload) => {
        try {
            const safeName = String((payload && payload.filename) || 'just-scan-backup.json').replace(/[^a-zA-Z0-9._-]/g, '_');
            const res = await dialog.showSaveDialog(mainWindow, { title: 'تصدير نسخة احتياطية', defaultPath: path.join(app.getPath('documents'), safeName), filters: [{ name: 'JSON', extensions: ['json'] }] });
            if (res.canceled || !res.filePath) return { saved: false, canceled: true };
            fs.writeFileSync(res.filePath, String((payload && payload.content) || ''), 'utf8');
            return { saved: true, path: res.filePath };
        } catch (e) { return { saved: false, error: String((e && e.message) || e) }; }
    });
    ipcMain.handle('backup:open', async () => {
        try {
            const res = await dialog.showOpenDialog(mainWindow, { title: 'استيراد نسخة احتياطية', properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
            if (res.canceled || !res.filePaths || !res.filePaths[0]) return { canceled: true };
            return { canceled: false, content: fs.readFileSync(res.filePaths[0], 'utf8') };
        } catch (e) { return { canceled: true, error: String((e && e.message) || e) }; }
    });

    ipcMain.handle('updates:check', async () => {
        if (!app.isPackaged) return { state: 'dev' };
        try {
            const r = await autoUpdater.checkForUpdates();
            return { state: 'checked', version: r && r.updateInfo ? r.updateInfo.version : '' };
        } catch (e) {
            return { state: 'error', message: String((e && e.message) || e) };
        }
    });
    ipcMain.handle('updates:install', () => {
        if (updateReady) { setImmediate(() => autoUpdater.quitAndInstall()); return true; }
        return false;
    });
}

// ---------------- Auto update (electron-updater / GitHub Releases) ----------------
let autoUpdater = null;
let updateReady = false;

function sendUpdateStatus(status) {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:status', status);
}

function setupUpdater() {
    try {
        ({ autoUpdater } = require('electron-updater'));
    } catch (e) {
        log('electron-updater unavailable:', e.message);
        return;
    }
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('checking-for-update', () => sendUpdateStatus({ state: 'checking' }));
    autoUpdater.on('update-available', info => sendUpdateStatus({ state: 'available', version: info && info.version }));
    autoUpdater.on('update-not-available', info => sendUpdateStatus({ state: 'none', version: info && info.version }));
    autoUpdater.on('download-progress', p => sendUpdateStatus({ state: 'downloading', percent: Math.round((p && p.percent) || 0) }));
    autoUpdater.on('update-downloaded', info => { updateReady = true; sendUpdateStatus({ state: 'downloaded', version: info && info.version }); });
    autoUpdater.on('error', err => sendUpdateStatus({ state: 'error', message: String((err && err.message) || err) }));
    if (app.isPackaged) {
        setTimeout(() => { autoUpdater.checkForUpdates().catch(err => sendUpdateStatus({ state: 'error', message: String((err && err.message) || err) })); }, 5000);
    }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        }
    });

    app.whenReady().then(async () => {
        if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
        await startBridge();
        setupDevicePickers();
        setupIpc();
        setupUpdater();
        createWindow();
        app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
    });

    app.on('window-all-closed', () => {
        stopBridge();
        if (process.platform !== 'darwin') app.quit();
    });
    app.on('before-quit', stopBridge);
}
