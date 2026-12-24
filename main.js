'use strict';

/*
 * Just Scan - Windows background agent / bridge (Electron main process).
 *
 * Not a scanner UI: this process signs in once with the mobile-created account, then lives in the
 * notification area (tray). Clicking the tray icon opens a small status popup with the online/offline
 * state and the connection methods (Internet/Firebase, LAN, Bluetooth, auto-discovery).
 * All scanner screens stay in the web/PWA app (index.html) and are not shipped in the desktop build.
 */

const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, Notification, shell, screen, desktopCapturer } = require('electron');
const path = require('path');
const fs = require('fs');
const { createAgent } = require('./bridge/agent');

const APP_ID = 'com.voltir.justscan';
const ALLOWED_EXTERNAL = /^https?:\/\//i;
const WIN_WIDTH = 360;
const MIN_HEIGHT = 240;
const MAX_HEIGHT = 820;
const HIDDEN_ARG = Array.isArray(process.argv) && process.argv.indexOf('--hidden') >= 0;

let tray = null;
let win = null;
let windowReady = false;
let agent = null;
let settingsFile = '';
let autoLaunch = true;
let loginNotice = '';
let windowMode = 'login';
let transitioningLogin = false;
let loginHideTimer = null;
let isQuitting = false;
let shutdownStarted = false;
let shutdownComplete = false;
let lastHeight = 560;
let lastMenuKey = '';
let updateState = { state: 'idle' };
let updateReady = false;
let autoUpdater = null;
let scheduledSecondInstance = false;

function log() {
    try { console.log.apply(console, ['[just-scan]'].concat(Array.prototype.slice.call(arguments))); } catch (e) { /* ignore */ }
}
function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

// ---------------- Remote desktop frame capture (primary display, scaled JPEG) ----------------
async function captureScreenFrame(opts) {
    opts = opts || {};
    const display = screen.getPrimaryDisplay();
    const sw = Math.max(1, display.size.width);
    const sh = Math.max(1, display.size.height);
    // Never upscale beyond the real screen width; allow up to native 1280 for sharp text.
    const width = Math.max(160, Math.min(1280, sw, Math.round(Number(opts.width) || 1088)));
    const height = Math.max(90, Math.round(width * sh / sw));
    const quality = Math.max(20, Math.min(90, Math.round(Number(opts.quality) || 68)));
    const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width, height },
        fetchWindowIcons: false
    });
    if (!Array.isArray(sources) || !sources.length) return null;
    let source = sources.find((s) => s && String(s.display_id || '') === String(display.id)) || sources[0];
    const thumb = source && source.thumbnail;
    if (!thumb || (typeof thumb.isEmpty === 'function' && thumb.isEmpty())) return null;
    const jpeg = thumb.toJPEG(quality);
    if (!jpeg || !jpeg.length) return null;
    const size = thumb.getSize();
    // The thumbnail has no mouse pointer, so publish the real cursor position with every frame
    // and let the phone draw a crisp pointer overlay on top of the screen image.
    let cursor = null;
    try {
        const pt = typeof screen.getCursorScreenPoint === 'function' ? screen.getCursorScreenPoint() : null;
        const b = display.bounds || { x: 0, y: 0, width: sw, height: sh };
        if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
            const u = Math.max(0, Math.min(1, (pt.x - (Number(b.x) || 0)) / sw));
            const v = Math.max(0, Math.min(1, (pt.y - (Number(b.y) || 0)) / sh));
            cursor = { u: Math.round(u * 10000) / 10000, v: Math.round(v * 10000) / 10000 };
        }
    } catch (e) { cursor = null; }
    return {
        dataUrl: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
        width: size.width || width,
        height: size.height || height,
        screenWidth: sw,
        screenHeight: sh,
        cursor
    };
}

// ---------------- Settings ----------------
function readSettings() {
    try {
        if (fs.existsSync(settingsFile)) {
            const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
            if (parsed && typeof parsed === 'object') return parsed;
        }
    } catch (e) { log('settings read failed:', e && e.message); }
    return {};
}
function writeSettingsFile() {
    try {
        const data = Object.assign({}, agent ? agent.getSettings() : {}, { autoLaunch: !!autoLaunch });
        fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
        fs.writeFileSync(settingsFile, JSON.stringify(data, null, 2), 'utf8');
    } catch (e) { log('settings write failed:', e && e.message); }
}

function getFullState() {
    const base = agent ? agent.getState() : { signedIn: false, account: null, online: false, statusText: 'غير متصل', statusSub: '', channels: null, lastCommand: { message: '', source: '', at: 0, count: 0 }, version: app.getVersion() };
    return Object.assign({}, base, {
        autoLaunch: !!autoLaunch,
        update: updateState,
        notice: loginNotice || '',
        version: app.getVersion()
    });
}

function pushState() {
    if (win && !win.isDestroyed() && windowReady) {
        try { win.webContents.send('state', getFullState()); } catch (e) { /* ignore */ }
    }
    updateTray();
}

// ---------------- Tray ----------------
function iconPath() {
    const ico = path.join(__dirname, 'build', 'icon.ico');
    if (process.platform === 'win32' && fs.existsSync(ico)) return ico;
    return path.join(__dirname, 'build', 'icon.png');
}
function trayImage() {
    let img = nativeImage.createFromPath(iconPath());
    if (process.platform === 'win32' && !img.isEmpty()) img = img.resize({ width: 16, height: 16 });
    return img;
}
function updateTray() {
    if (!tray) return;
    const st = getFullState();
    const tip = !st.signedIn ? 'Just Scan — غير مسجل الدخول' : ('Just Scan — ' + (st.online ? 'متصل' : 'غير متصل'));
    try { tray.setToolTip(tip); } catch (e) { /* ignore */ }
    const key = [st.signedIn ? '1' : '0', st.online ? '1' : '0', autoLaunch ? '1' : '0', updateState.state === 'downloaded' ? '1' : '0'].join('|');
    if (key === lastMenuKey) return;
    lastMenuKey = key;
    const items = [];
    if (!st.signedIn) {
        items.push({ label: 'تسجيل الدخول', click: () => { loginNotice = ''; showWindow('login'); } });
    } else {
        items.push({ label: 'الحالة: ' + (st.online ? 'متصل ●' : 'غير متصل ○'), enabled: false });
        items.push({ label: 'فتح لوحة التحكم', click: () => showWindow('status') });
        items.push({ type: 'separator' });
        items.push({ label: 'تسجيل الخروج', click: () => { doLogout(); } });
    }
    items.push({ label: 'تشغيل مع بدء Windows', type: 'checkbox', checked: !!autoLaunch, click: (menuItem) => { setAutoLaunch(!!menuItem.checked); } });
    if (updateState.state === 'downloaded') {
        items.push({ label: 'تثبيت التحديث ' + (updateState.version || ''), click: () => { installUpdate(); } });
    }
    items.push({ type: 'separator' });
    items.push({ label: 'خروج', click: () => { quitApp(); } });
    try { tray.setContextMenu(Menu.buildFromTemplate(items)); } catch (e) { log('tray menu error:', e && e.message); }
}
function createTray() {
    try {
        tray = new Tray(trayImage());
    } catch (e) {
        log('tray create failed:', e && e.message);
        return;
    }
    tray.on('click', () => { toggleWindow(); });
    tray.on('double-click', () => { showWindow(); });
    tray.on('right-click', () => { try { tray.popUpContextMenu(); } catch (e) { /* ignore */ } });
    updateTray();
}

// ---------------- Windows ----------------
function computeBounds(height, mode) {
    const W = WIN_WIDTH;
    const H = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(Number(height) || 560)));
    if (mode === 'login') {
        const wa = screen.getPrimaryDisplay().workArea;
        return { x: Math.round(wa.x + (wa.width - W) / 2), y: Math.round(wa.y + (wa.height - H) / 2), width: W, height: H };
    }
    let tb = { x: 0, y: 0, width: 0, height: 0 };
    try { if (tray) tb = tray.getBounds(); } catch (e) { /* ignore */ }
    let d = screen.getPrimaryDisplay();
    if (tb.width && tb.height) {
        d = screen.getDisplayNearestPoint({ x: Math.round(tb.x + tb.width / 2), y: Math.round(tb.y + tb.height / 2) });
    }
    const wa = d.workArea;
    let x, y;
    if (tb.width && tb.height) {
        x = Math.round(tb.x + tb.width / 2 - W / 2);
        const above = tb.y - H - 6;
        y = above >= wa.y ? above : tb.y + tb.height + 6;
    } else {
        x = wa.x + wa.width - W - 8;
        y = wa.y + wa.height - H - 8;
    }
    x = Math.max(wa.x + 4, Math.min(x, wa.x + wa.width - W - 4));
    y = Math.max(wa.y + 4, Math.min(y, wa.y + wa.height - H - 4));
    return { x, y, width: W, height: H };
}

function createWindow() {
    win = new BrowserWindow({
        width: WIN_WIDTH,
        height: lastHeight,
        show: false,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        hasShadow: false,
        title: 'Just Scan Control',
        icon: iconPath(),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false
        }
    });
    try { win.setMenuBarVisibility(false); } catch (e) { /* ignore */ }
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (url && ALLOWED_EXTERNAL.test(url)) shell.openExternal(url);
        return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => {
        if (!/^file:/i.test(url || '')) {
            event.preventDefault();
            if (ALLOWED_EXTERNAL.test(url || '')) shell.openExternal(url);
        }
    });
    win.on('blur', () => {
        if (isQuitting || !win || !win.isVisible() || transitioningLogin) return;
        if (agent && agent.getState().signedIn) hideWindow();
    });
    win.on('close', (event) => {
        if (isQuitting) return;
        event.preventDefault();
        if (agent && agent.getState().signedIn) hideWindow();
        else quitApp();
    });
    win.on('closed', () => { win = null; windowReady = false; });
    win.webContents.once('did-finish-load', () => {
        windowReady = true;
        pushState();
        if (!HIDDEN_ARG || !agent || !agent.getState().signedIn) showWindow();
    });
    win.loadFile(path.join(__dirname, 'desktop.html'));
}

function showWindow(mode) {
    if (!win || win.isDestroyed()) return;
    const signedIn = !!(agent && agent.getState().signedIn);
    windowMode = mode || (signedIn ? 'status' : 'login');
    if (transitioningLogin) {
        transitioningLogin = false;
        if (loginHideTimer) { clearTimeout(loginHideTimer); loginHideTimer = null; }
    }
    const b = computeBounds(lastHeight, signedIn ? windowMode : 'login');
    try { win.setBounds(b); } catch (e) { /* ignore */ }
    if (!win.isVisible()) win.show();
    try { win.focus(); } catch (e) { /* ignore */ }
    pushState();
}
function hideWindow() {
    if (win && !win.isDestroyed() && win.isVisible()) win.hide();
}
function toggleWindow() {
    if (win && win.isVisible()) hideWindow();
    else showWindow();
}

function resizeWindow(height) {
    let h = Number(height);
    if (!Number.isFinite(h)) return;
    h = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(h)));
    lastHeight = h;
    if (!win || win.isDestroyed()) return;
    const signedIn = !!(agent && agent.getState().signedIn);
    const mode = signedIn ? windowMode : 'login';
    if (transitioningLogin) {
        try { win.setBounds(Object.assign({}, win.getBounds(), { height: h })); } catch (e) { /* ignore */ }
        return;
    }
    const b = computeBounds(h, mode);
    try { win.setBounds(b); } catch (e) { /* ignore */ }
}

// ---------------- Notifications / auto launch ----------------
function notify(title, body) {
    try {
        if (!Notification.isSupported()) return;
        const n = new Notification({ title: title, body: body, silent: false, icon: iconPath() });
        n.on('click', () => { showWindow(); });
        n.show();
    } catch (e) { log('notification failed:', e && e.message); }
}
function applyAutoLaunch() {
    if (!app.isPackaged) return;
    try {
        const signedIn = !!(agent && agent.getState().signedIn);
        app.setLoginItemSettings({ openAtLogin: !!autoLaunch && signedIn, path: process.execPath, args: ['--hidden'] });
    } catch (e) { log('auto launch error:', e && e.message); }
}
function setAutoLaunch(on) {
    autoLaunch = !!on;
    writeSettingsFile();
    applyAutoLaunch();
    pushState();
}

// ---------------- Agent events ----------------
function onLoggedIn() {
    loginNotice = '';
    writeSettingsFile();
    applyAutoLaunch();
    pushState();
    notify('Just Scan', 'تم ربط الحساب. التطبيق يعمل الآن في الخلفية — اضغط على أيقونة Just Scan في شريط الإشعارات لعرض الحالة.');
    // Let the renderer show a brief success state, then disappear to the tray.
    transitioningLogin = true;
    if (loginHideTimer) clearTimeout(loginHideTimer);
    loginHideTimer = setTimeout(() => {
        loginHideTimer = null;
        transitioningLogin = false;
        if (agent && agent.getState().signedIn) hideWindow();
    }, 650);
    pushState();
}
function onForcedLogout(info) {
    const reason = info && info.reason;
    loginNotice = reason === 'banned' ? 'تم تعطيل هذا الحساب مؤقتاً، راجع الإدارة.'
        : (reason === 'removed' ? 'لم يعد هذا الحساب موجوداً في Firebase.' : '');
    writeSettingsFile();
    applyAutoLaunch();
    pushState();
    if (reason === 'banned' || reason === 'removed') {
        notify('Just Scan', loginNotice);
        showWindow('login');
    }
}
async function doLogout() {
    if (!agent) return;
    loginNotice = '';
    try { await agent.logout(); } catch (e) { /* ignore */ }
    applyAutoLaunch();
    showWindow('login');
}
function quitApp() {
    isQuitting = true;
    try { if (tray) tray.destroy(); } catch (e) { /* ignore */ }
    try { app.quit(); } catch (e) { /* ignore */ }
}

// ---------------- Updates ----------------
function setUpdateState(next) {
    updateState = next || { state: 'idle' };
    pushState();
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
    autoUpdater.on('checking-for-update', () => setUpdateState({ state: 'checking' }));
    autoUpdater.on('update-available', (info) => setUpdateState({ state: 'available', version: (info && info.version) || '' }));
    autoUpdater.on('update-not-available', (info) => setUpdateState({ state: 'none', version: (info && info.version) || '' }));
    autoUpdater.on('download-progress', (p) => setUpdateState({ state: 'downloading', percent: Math.round((p && p.percent) || 0) }));
    autoUpdater.on('update-downloaded', (info) => {
        updateReady = true;
        setUpdateState({ state: 'downloaded', version: (info && info.version) || '' });
        notify('Just Scan', 'تم تحميل تحديث جديد (' + ((info && info.version) || '') + '). اضغط هنا لتثبيته.');
    });
    autoUpdater.on('error', (err) => setUpdateState({ state: 'error', message: String((err && err.message) || err) }));
    if (app.isPackaged) {
        setTimeout(() => { autoUpdater.checkForUpdates().catch((err) => setUpdateState({ state: 'error', message: String((err && err.message) || err) })); }, 8000);
    }
}
async function checkForUpdates() {
    if (!app.isPackaged || !autoUpdater) return { state: 'dev' };
    try {
        const r = await autoUpdater.checkForUpdates();
        return { state: 'checked', version: r && r.updateInfo ? r.updateInfo.version : '' };
    } catch (e) {
        return { state: 'error', message: String((e && e.message) || e) };
    }
}
function installUpdate() {
    if (updateReady && autoUpdater) { setImmediate(() => autoUpdater.quitAndInstall()); return true; }
    return false;
}

// ---------------- IPC ----------------
function setupIpc() {
    ipcMain.handle('control:get-state', () => getFullState());
    ipcMain.handle('auth:login', async (_e, payload) => {
        const phone = payload && payload.phone;
        const password = payload && payload.password;
        const res = agent ? await agent.login(phone, password) : { ok: false, error: 'no-agent', message: 'التطبيق لم يبدأ بعد.' };
        if (res && res.ok) loginNotice = '';
        return res;
    });
    ipcMain.handle('auth:logout', async () => { await doLogout(); return { ok: true }; });
    ipcMain.handle('channels:set', async (_e, payload) => {
        if (agent && payload && payload.name) await agent.setChannel(payload.name, payload.on);
        return getFullState();
    });
    ipcMain.handle('bluetooth:list-ports', async () => {
        if (agent) await agent.listSerialPorts();
        return getFullState();
    });
    ipcMain.handle('bluetooth:set-port', async (_e, port) => {
        if (agent) await agent.setBluetoothPort(port);
        return getFullState();
    });
    ipcMain.handle('agent:reconnect', async () => {
        if (agent) await agent.reconnect();
        return getFullState();
    });
    ipcMain.handle('app:set-auto-launch', (_e, on) => { setAutoLaunch(!!on); return { autoLaunch: !!autoLaunch }; });
    ipcMain.handle('window:resize', (_e, height) => { resizeWindow(height); return true; });
    ipcMain.handle('window:close', () => {
        if (agent && agent.getState().signedIn) hideWindow();
        else quitApp();
        return true;
    });
    ipcMain.handle('updates:check', () => checkForUpdates());
    ipcMain.handle('updates:install', () => installUpdate());
    ipcMain.handle('app:open-external', (_e, url) => {
        if (typeof url === 'string' && ALLOWED_EXTERNAL.test(url)) return shell.openExternal(url);
        return false;
    });
}

// ---------------- App lifecycle ----------------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (agent && agent.getState().signedIn) showWindow();
        else { loginNotice = ''; showWindow('login'); }
    });

    app.whenReady().then(() => {
        if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
        settingsFile = path.join(app.getPath('userData'), 'agent-settings.json');
        const saved = readSettings();
        autoLaunch = saved.autoLaunch !== false;
        agent = createAgent({
            settings: saved,
            save: () => writeSettingsFile(),
            userDataDir: app.getPath('userData'),
            captureScreen: captureScreenFrame,
            log: function () { log.apply(null, arguments); }
        });
        agent.onState(() => { pushState(); });
        agent.on('login', () => { onLoggedIn(); });
        agent.on('logout', (info) => { onForcedLogout(info); });
        setupIpc();
        setupUpdater();
        createTray();
        createWindow();
        agent.start();
        applyAutoLaunch();
    });

    app.on('activate', () => { if (win) showWindow(); });
    // Keep running in the tray even when the popup is closed.
    app.on('window-all-closed', () => { /* no-op: background agent */ });

    app.on('before-quit', (event) => {
        isQuitting = true;
        if (shutdownComplete) return;
        event.preventDefault();
        if (shutdownStarted) return;
        shutdownStarted = true;
        Promise.race([agent ? agent.shutdown() : Promise.resolve(), wait(1500)]).catch(() => {}).finally(() => {
            shutdownComplete = true;
            app.quit();
        });
    });

    process.on('uncaughtException', (err) => { log('uncaught exception:', (err && err.stack) || err); });
    process.on('unhandledRejection', (err) => { log('unhandled rejection:', (err && err.message) || err); });
}
