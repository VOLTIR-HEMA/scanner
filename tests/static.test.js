'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

function inlineScripts(html) {
    const out = [];
    const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html))) out.push(m[1]);
    return out;
}

test('all application scripts parse without syntax errors', () => {
    ['index.html', 'admin.html'].forEach(f => {
        inlineScripts(read(f)).forEach((code, i) => {
            assert.doesNotThrow(() => new vm.Script(code, { filename: f + '#inline' + i }), f + ' inline script ' + i);
        });
    });
    ['js/storage.js', 'js/transport.js', 'js/updater.js', 'js/remote.js', 'main.js', 'preload.js', 'desktop.js', 'bridge/server.js', 'bridge/discover.js', 'bridge/firebase.js', 'bridge/keyboard.js', 'bridge/remote.js', 'bridge/agent.js', 'tests/remote.test.js'].forEach(f => {
        assert.doesNotThrow(() => new vm.Script(read(f), { filename: f }), f);
    });
});

test('desktop app is self-contained offline (vendored libs, no CDN scripts)', () => {
    const index = read('index.html');
    assert.ok(index.includes('src="vendor/html5-qrcode.min.js"'));
    assert.ok(index.includes('src="vendor/sweetalert2.all.min.js"'));
    assert.ok(fs.existsSync(path.join(ROOT, 'vendor', 'html5-qrcode.min.js')));
    assert.ok(fs.existsSync(path.join(ROOT, 'vendor', 'sweetalert2.all.min.js')));
    assert.ok(!/<script[^>]+src="https?:\/\//i.test(index), 'index.html must not load scripts from the internet');
    const admin = read('admin.html');
    assert.ok(!/<script[^>]+src="https?:\/\//i.test(admin));
});

test('no baked-in developer account and no single-session/device lock', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'users.json')), false, 'users.json dev account must be removed');
    const index = read('index.html');
    const admin = read('admin.html');
    assert.ok(!index.includes('activeSessions'));
    assert.ok(!admin.includes('activeSessions'));
    assert.ok(!index.includes('beforeunload'));
    assert.ok(!index.includes('localStorage.clear'));
    assert.ok(index.includes('JSStore.clearSession()'));
    assert.ok(index.includes("JSStore.verifyOffline(phone, pass)") || index.includes('verifyOffline'));
});

test('offline storage + transport hooks are wired into the app', () => {
    const index = read('index.html');
    assert.ok(index.includes('src="js/storage.js"'));
    assert.ok(index.includes('src="js/transport.js"'));
    assert.ok(index.includes('src="js/updater.js"'));
    assert.ok(index.includes('Transport.send(message)'));
    assert.ok(index.includes('JSStore.flushOutbox()'));
    assert.ok(!index.includes('JSStore.exportBackup()'), 'backup UI must be removed from the mobile app');
    assert.ok(!index.includes('JSStore.importBackup(text)'), 'backup UI must be removed from the mobile app');
    assert.ok(index.includes('Transport.connectSerial()'));
    assert.ok(index.includes('Transport.connectBluetooth()'));
    assert.ok(index.includes('transport-tab-content'));
    const storageSrc = read('js/storage.js');
    assert.ok(storageSrc.includes('exportBackup') && storageSrc.includes('importBackup'), 'storage backup APIs stay internal');
});

test('mobile web UI: expired logout, idle camera, custom icons, keypad toggle, simplified auth and no backup section', () => {
    const index = read('index.html');

    // 1) Expired-subscription screen has a logout button
    const lockBlock = index.slice(index.indexOf('<div id="lock-screen">'), index.indexOf('<div id="welcome-screen"'));
    assert.ok(lockBlock.includes('lock-logout-btn'));
    assert.ok(/onclick="logout\(\)"/.test(lockBlock));

    // 2) Camera pauses into an idle state and resumes with تشغيل
    assert.ok(index.includes('id="scanner-idle"'));
    assert.ok(index.includes('onclick="resumeScanner()"'));
    assert.ok(index.includes('وقت الاستعداد') || index.includes('وضع الاستعداد'));
    assert.ok(index.includes('function pauseScanner()'));
    assert.ok(index.includes('SCANNER_IDLE_MS'));
    assert.ok(index.includes('visibilitychange'));

    // 3) Custom inline SVG icons, no emojis left in the top bar
    assert.ok(index.includes('class="svg-sprite"'));
    assert.ok(index.includes('<symbol id="i-brand"'));
    const topBar = index.slice(index.indexOf('<div class="top-bar">'), index.indexOf('<div class="scanner-section">'));
    assert.ok((topBar.match(/<svg class="ico"/g) || []).length >= 5, 'top bar uses 5 custom SVG icons');
    ['🔦', '📷', '⌨️', '🔄', '⚙️'].forEach(e => assert.ok(!topBar.includes(e), 'top bar emoji must be removed: ' + e));

    // 4) Status-box toggle + 9-grid keypad + configurable side keys
    assert.ok(index.includes('id="layout-toggle"'));
    assert.ok(index.includes('onclick="toggleKeypadMode()"'));
    assert.ok(index.includes('id="keypad-panel"'));
    assert.ok(index.includes('id="keypad-side"'));
    assert.ok(index.includes('id="keypad-config-list"'));
    assert.ok(index.includes('keypadButtons'));
    for (let d = 0; d <= 9; d++) assert.ok(index.includes(`onclick="keypadPressDigit('${d}')"`), 'digit ' + d);

    // 5) Digits only fill the buffer; Enter must be pressed manually
    const digitFn = index.slice(index.indexOf('function keypadPressDigit('), index.indexOf('function keypadPressEnter('));
    assert.ok(!digitFn.includes('masterSend') && !digitFn.includes('_ent'), 'digit key must not send or auto-enter');
    assert.ok(index.includes("masterSend(value + '_ent')"), 'Enter key sends buffer + enter');

    // 6) Login/signup ask for phone + password only
    const regFn = index.slice(index.indexOf('async function handleSignup()'), index.indexOf('async function logout()'));
    assert.ok(regFn.includes("getElementById('reg-phone')") && regFn.includes("getElementById('reg-pass')"));
    assert.ok(!regFn.includes('reg-name') && !regFn.includes('reg-act'));
    assert.ok(index.includes('id="reg-phone"') && index.includes('id="reg-pass"'));
    assert.ok(!index.includes('id="reg-name"') && !index.includes('id="reg-act"'));

    // 7) Backup section removed completely from the mobile app
    assert.ok(!/backup/i.test(index), 'index.html must not contain backup UI or handlers');
});

test('v5.1 remote control mode: normal app by default, computer-screen button in header, compact layout only in remote mode', () => {
    const index = read('index.html');
    // remote module is loaded locally (offline/self-contained)
    assert.ok(index.includes('src="js/remote.js"'));

    // 1) Scanner smart/fixed toggle is restored; mode is loaded from storage again.
    assert.ok(index.includes("let scannerMode = (JSStore.getItem('scannerMode') === 'smart') ? 'smart' : 'fixed';"));
    assert.ok(index.includes('id="scan-mode-btn"'));
    assert.ok(index.includes('onclick="toggleScannerMode()"'));
    const toggleModeFn = index.slice(index.indexOf('async function toggleScannerMode()'), index.indexOf('function resetSmartScanAfterSuccess()'));
    assert.ok(toggleModeFn.includes("scannerMode = (scannerMode === 'smart') ? 'fixed' : 'smart'"));
    assert.ok(toggleModeFn.includes("JSStore.setItem('scannerMode', scannerMode)"));
    assert.ok(toggleModeFn.includes('pauseScanner()') && toggleModeFn.includes('startSmartScanner(currentCameraMode)'));
    assert.ok(index.includes('function resetSmartScanAfterSuccess()'), 'scan box still resets after a successful scan');
    assert.ok(index.includes('resetSmartScanAfterSuccess()'));
    assert.ok(index.includes("box.removeAttribute('style')"), 'smart box reset uses CSS default size for the current layout');

    // 2) Computer-screen on/off button lives in the header action buttons beside the logo.
    const header = index.slice(index.indexOf('<div class="top-bar">'), index.indexOf('<div class="scanner-section">'));
    assert.ok(header.includes('id="remote-mode-btn"'), 'remote mode button must be in the top bar');
    assert.ok(header.includes('onclick="toggleRemoteMode()"'));
    assert.ok(header.includes('href="#i-desktop"'));
    assert.ok(index.indexOf('id="remote-mode-btn"') < index.indexOf('<div class="scanner-section">') && index.indexOf('id="remote-mode-btn"') > index.indexOf('class="action-btns"'));
    assert.ok(!index.includes('id="remote-toggle-btn"') && !index.includes('toggleRemoteView'), 'old in-panel toggle is removed');
    assert.ok(index.includes('function toggleRemoteMode()'));
    assert.ok(index.includes('remoteModeOn = false;'), 'remote mode is off by default (no auto-start)');
    assert.ok(index.includes("JSStore.getItem('remoteModeOn') === '1'"), 'remote mode preference is restored');
    assert.ok(index.includes("JSStore.setItem('remoteModeOn', '1')") && index.includes("JSStore.setItem('remoteModeOn', '0')"));
    assert.ok(index.includes("document.body.classList.toggle('remote-mode', remoteModeOn)"));
    assert.ok(index.includes('if (remoteModeOn && remoteCanView()) startRemoteViewing();'), 'remote view resumes when the app returns to the foreground in remote mode');

    // 3) Remote panel renders right below the scanner (and above the invoice row), hidden unless remote mode is on.
    const scannerPos = index.indexOf('<div class="scanner-section">');
    const remotePos = index.indexOf('id="remote-panel"');
    const billPos = index.indexOf('class="bill-actions-row"');
    assert.ok(scannerPos > 0 && remotePos > scannerPos && billPos > remotePos, 'computer screen panel must be right below the scanner');
    assert.ok(/\.remote-panel\s*\{[^}]*display:\s*none/s.test(index));
    assert.ok(/body\.remote-mode \.remote-panel\s*\{[^}]*display:\s*block/s.test(index));
    ['remote-viewport', 'remote-screen-img', 'remote-zoom-in', 'remote-zoom-out',
        'remote-zoom-reset', 'remote-dot', 'remote-status-text', 'remote-placeholder-text', 'remote-zoom-badge'].forEach(id => {
        assert.ok(index.includes('id="' + id + '"'), 'missing remote UI element: ' + id);
    });
    assert.ok(index.includes('onclick="remoteZoomStep('));
    assert.ok(index.includes('onclick="remoteZoomReset()"'));
    assert.ok(index.includes('JSTRemote.createClient'));
    assert.ok(index.includes('JSTRemote.createGestureMachine'));
    assert.ok(index.includes('JSTRemote.mapPointToScreen'));
    assert.ok(index.includes('remoteClient.sendMove'));
    assert.ok(index.includes('remoteClient.sendClick'));
    assert.ok(index.includes('onFrame: (frame) => setRemoteImageFrame(frame)'));
    assert.ok(index.includes('setPointerCapture'), 'multi-touch pointer events are captured on the screen view');

    // 4) Status + result strip moved inside the camera frame (transparent overlay at its bottom); old card removed.
    assert.ok(!index.includes('<div class="result-container">'), 'status card between scanner and buttons is removed');
    const overlayPos = index.indexOf('id="scanner-status-overlay"');
    assert.ok(overlayPos > scannerPos && overlayPos < remotePos, 'status overlay must live inside the scanner shell');
    const overlayHtml = index.slice(overlayPos, index.indexOf('</div>\n        </div>\n    </div>', overlayPos));
    assert.ok(overlayHtml.includes('id="connection-status"') && overlayHtml.includes('id="result-text"'));
    assert.ok(/\.scanner-status-overlay\s*\{[^}]*position:\s*absolute[^}]*bottom:/s.test(index));
    assert.ok(/\.scanner-status-overlay\s*\{[^}]*background:\s*transparent/s.test(index));

    // 5) Keypad toggle button moved next to the sales/purchases invoice buttons.
    const billRow = index.slice(billPos, index.indexOf('<div id="dynamic-buttons"'));
    assert.ok(billRow.includes('id="bill-mode-btn"') && billRow.includes('id="pro-bill-mode-btn"') && billRow.includes('id="layout-toggle"'));
    assert.ok(billRow.includes('onclick="toggleKeypadMode()"'));
    assert.ok(index.indexOf('id="layout-toggle"') < index.indexOf('id="keypad-panel"'));
    // Existing scanner/keypad controls remain present.
    ['scanner-idle', 'focus-btn', 'keypad-panel', 'keypad-side', 'dynamic-buttons'].forEach(id => {
        assert.ok(index.includes('id="' + id + '"'), 'existing control removed: ' + id);
    });
    assert.ok(index.includes('id="scanner-controls"') && index.indexOf('id="focus-btn"') < index.indexOf('id="scan-mode-btn"'));

    // 6) Normal layout keeps original camera/keypad sizes; compact overrides are scoped to body.remote-mode.
    assert.ok(/#reader\s*\{[^}]*height:\s*250px/s.test(index), 'normal camera stays 250px high');
    assert.ok(/\.smart-scan-overlay\s*\{[^}]*height:\s*250px/s.test(index));
    assert.ok(/\.kp-num\s*\{[^}]*min-height:\s*48px/s.test(index));
    assert.ok(/body\.remote-mode #reader\s*\{[^}]*height:\s*150px/s.test(index));
    assert.ok(/body\.remote-mode \.scanner-idle\s*\{[^}]*height:\s*150px/s.test(index));
    assert.ok(/body\.remote-mode \.smart-scan-overlay\s*\{[^}]*height:\s*150px/s.test(index));
    assert.ok(/body\.remote-mode \.kp-num\s*\{[^}]*min-height:\s*42px/s.test(index));
    assert.ok(/\.remote-viewport\s*\{[^}]*touch-action:\s*none/s.test(index));

    const remoteSrc = read('js/remote.js');
    assert.ok(remoteSrc.includes('createClient') && remoteSrc.includes('createGestureMachine') && remoteSrc.includes('zoomViewAt'));
    const urls = remoteSrc.match(/https?:\/\/[^\s'"`)]+/g) || [];
    assert.ok(urls.every(u => u.startsWith('https://just-scan-19ce1-default-rtdb.firebaseio.com')), 'remote.js must not reference external scripts/CDNs: ' + urls.join(', '));
});

test('desktop agent streams the screen and controls the mouse without native modules', () => {
    const main = read('main.js');
    assert.ok(main.includes('desktopCapturer'));
    assert.ok(main.includes('async function captureScreenFrame('));
    assert.ok(main.includes('thumbnailSize'));
    assert.ok(main.includes('toJPEG'));
    assert.ok(main.includes('captureScreen: captureScreenFrame'));
    const agent = read('bridge/agent.js');
    assert.ok(agent.includes("require('./remote')"));
    assert.ok(agent.includes('remoteMod.createRemoteController'));
    assert.ok(agent.includes('remoteMod.createRemoteWatcher'));
    assert.ok(agent.includes('remote: remoteEnabled'));
    const remoteSrc = read('bridge/remote.js');
    assert.ok(remoteSrc.includes('createRemoteController') && remoteSrc.includes('createMouseSink') && remoteSrc.includes('createRemoteWatcher'));
    assert.ok(fs.existsSync(path.join(ROOT, 'bridge', 'mouse-helper.ps1')));
    assert.ok(!remoteSrc.includes('robotjs') && !remoteSrc.includes('nut-js'), 'mouse control uses the built-in SendInput helper, not native modules');
    const pkg = JSON.parse(read('package.json'));
    assert.equal(pkg.build.npmRebuild, false, 'npmRebuild stays false');
    assert.ok(pkg.build.files.includes('bridge/**/*'));
    assert.ok(!pkg.build.files.includes('tests/**/*'));
});

test('admin page tolerates malformed / partial user records without crashing', async () => {
    const html = read('admin.html');
    assert.ok(html.includes('function escapeAdminHtml'));
    assert.ok(!/u\.name\.toLowerCase\(\)/.test(html), 'search must not assume u.name exists');
    assert.ok(!/user\.phone\.startsWith\(/.test(html), 'render must not assume user.phone is a string');
    assert.ok(html.includes('u.password == null && u.name == null && u.expiryDate == null'), 'orphan sync fragments are skipped');

    const els = {};
    const el = (id) => {
        if (!els[id]) els[id] = { id, innerHTML: '', innerText: '', value: '', disabled: false, style: {}, classList: { add() {}, remove() {}, toggle() {} } };
        return els[id];
    };
    const alerts = [];
    const now = Date.now();
    const days = (n) => String(now + n * 86400000);
    const payload = {
        '01000000000': { customButtons: [], slotNames: [], lastUpdate: 1 }, // orphan sync fragment (no name/password/expiry)
        '01099998888': 'garbage',
        '01111111111': { name: 'أحمد <b>', password: 'p1', activity: 'صيدلية', expiryDate: days(10), isBanned: false },
        '01222222222': { password: 'p2', expiryDate: days(-1) } // missing name + activity
    };
    const ctx = {
        console,
        Date, Math, String, Number, Object, Array, parseInt, isNaN,
        alert: (m) => alerts.push(String(m)),
        confirm: () => true,
        fetch: async () => ({ ok: true, json: async () => payload }),
        document: {
            getElementById: el,
            querySelectorAll: () => []
        },
        window: {}
    };
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    for (const script of inlineScripts(html)) vm.runInContext(script, ctx);
    assert.equal(typeof ctx.loadUsers, 'function');
    await ctx.loadUsers();

    assert.deepEqual(alerts, []);
    assert.equal(els['stat-total'].innerText, 2);
    assert.equal(els['stat-active'].innerText, 1);
    assert.equal(els['stat-expired'].innerText, 1);
    assert.ok(els['userList'].innerHTML.includes('أحمد &lt;b&gt;'));
    assert.ok(els['userList'].innerHTML.includes('بدون اسم'));
    assert.ok(!els['userList'].innerHTML.includes('undefined'));
    assert.ok(!els['userList'].innerHTML.includes('01000000000'));

    els['searchInput'].value = 'أحمد';
    ctx.filterUsers();
    assert.ok(els['userList'].innerHTML.includes('أحمد'));
    assert.ok(!els['userList'].innerHTML.includes('بدون اسم'));

    els['searchInput'].value = 'لايوجد-مطابق';
    ctx.filterUsers();
    assert.ok(els['userList'].innerHTML.includes('لا توجد بيانات'));

    // Opening the card of a record with a missing name must not produce "undefined"
    ctx.openCard('01222222222');
    assert.ok(els['modalData'].innerHTML.includes('بدون اسم'));
    assert.ok(!els['modalData'].innerHTML.includes('undefined'));
});

test('versions stay in sync across app, package and bridge', () => {
    const pkg = JSON.parse(read('package.json'));
    const index = read('index.html');
    const m = index.match(/const APP_VERSION = '([^']+)'/);
    assert.ok(m, 'APP_VERSION missing');
    assert.equal(m[1], pkg.version);
    const bridge = require('../bridge/server.js');
    assert.equal(bridge.VERSION, pkg.version);
    const lock = JSON.parse(read('package-lock.json'));
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.packages[''].version, pkg.version);
    // Desktop build = background agent control panel only; the scanner web/PWA UI stays in the repo but is not shipped.
    ['desktop.html', 'desktop.css', 'desktop.js', 'main.js', 'preload.js', 'bridge/**/*', 'build/icon.ico', 'package.json'].forEach(f => {
        assert.ok(pkg.build.files.includes(f), 'desktop package must include ' + f);
    });
    ['index.html', 'admin.html', 'beep.mp3', 'vendor/**/*', 'js/**/*'].forEach(f => {
        assert.ok(!pkg.build.files.includes(f), 'desktop package must not ship mobile/web UI file ' + f);
    });
    assert.ok(fs.existsSync(path.join(ROOT, 'index.html')), 'mobile web app stays in the repository');
    assert.ok(fs.existsSync(path.join(ROOT, 'admin.html')), 'admin page stays in the repository');
    assert.equal(pkg.build.nsis.perMachine, false, 'installer must install per-user, not machine-wide');
    assert.equal(pkg.build.publish[0].owner, 'VOLTIR-HEMA');
    assert.equal(pkg.build.publish[0].repo, 'scanner');
    assert.ok(pkg.optionalDependencies && pkg.optionalDependencies.serialport, 'serialport must stay an optional dependency');
});

test('desktop agent control panel is offline/self-contained and exposes only the JSControl preload API', () => {
    const html = read('desktop.html');
    assert.ok(!/<script[^>]+src="https?:\/\//i.test(html));
    assert.ok(!/<link[^>]+href="https?:\/\//i.test(html));
    assert.ok(html.includes('Content-Security-Policy'));
    assert.ok(html.includes('desktop.js') && html.includes('desktop.css'));
    assert.ok(html.includes('دخول وربط الكمبيوتر'));
    assert.ok(html.includes('data-channel="internet"') && html.includes('data-channel="lan"') && html.includes('data-channel="bluetooth"') && html.includes('data-channel="auto"'));
    const preload = read('preload.js');
    assert.ok(preload.includes('contextBridge.exposeInMainWorld(\'JSControl\''));
    const main = read('main.js');
    assert.ok(main.includes('Tray') && main.includes('skipTaskbar: true') && main.includes('setLoginItemSettings'));
    assert.ok(main.includes("loadFile(path.join(__dirname, 'desktop.html'))"));
    assert.ok(!main.includes("loadFile(path.join(__dirname, 'index.html'))"), 'desktop app must not load the mobile scanner UI');
});

test('multi-user installer/session config: Electron userData is per OS user and no credentials are baked in', () => {
    const main = read('main.js');
    assert.ok(!/password\s*[:=]\s*['"][^'"]+['"]/i.test(main), 'no hardcoded passwords in main process');
    assert.ok(!/password\s*[:=]\s*['"][^'"]+['"]/i.test(read('preload.js')));
    const pkg = JSON.parse(read('package.json'));
    assert.equal(pkg.build.nsis.perMachine, false);
    assert.equal(pkg.build.nsis.deleteAppDataOnUninstall, false);
    // No custom userData path override: Electron defaults to %APPDATA%\Just Scan (per Windows user + per account profile storage inside it)
    assert.ok(!main.includes('setPath(\'userData\''));
});

test('bridge core parses legacy messages', () => {
    const bridge = require('../bridge/server.js');
    assert.equal(bridge.toSerialString('123_ent'), '123\r');
    assert.equal(bridge.toSerialString('enter'), '\r');
    assert.equal(bridge.toSerialString('esc'), '\x1b');
    assert.equal(bridge.toSerialString('f8'), '');
    assert.deepEqual(bridge.parseInput('ABC_ent'), { text: 'ABC', enter: true });
    assert.deepEqual(bridge.parseInput('f9'), { key: 'f9' });
});

test('LAN bridge accepts multiple clients offline, acks input, enforces optional token and serves /health', async () => {
    const bridge = require('../bridge/server.js');
    const { WebSocket } = require('ws');
    const srv = await bridge.createBridgeServer({ port: 18765, host: '127.0.0.1', mdns: false, token: 'secret', logger: () => {} });
    let ws1 = null, ws2 = null;
    try {
        const health = await new Promise((resolve, reject) => {
            http.get('http://127.0.0.1:' + srv.port + '/health', res => {
                let body = '';
                res.on('data', c => { body += c; });
                res.on('end', () => resolve(JSON.parse(body)));
            }).on('error', reject);
        });
        assert.equal(health.app, 'just-scan-bridge');
        assert.equal(health.tokenRequired, true);

        const connect = (url) => new Promise((resolve, reject) => {
            const ws = new WebSocket(url);
            ws.inbox = [];
            ws.on('message', d => ws.inbox.push(JSON.parse(String(d))));
            ws.on('open', () => resolve(ws));
            ws.on('error', reject);
        });
        const waitFor = async (ws, predicate, label) => {
            const deadline = Date.now() + 3000;
            while (Date.now() < deadline) {
                const idx = ws.inbox.findIndex(predicate);
                if (idx >= 0) return ws.inbox.splice(idx, 1)[0];
                await new Promise(r => setTimeout(r, 10));
            }
            throw new Error('timeout waiting for ' + label + '; inbox=' + JSON.stringify(ws.inbox));
        };
        ws1 = await connect('ws://127.0.0.1:' + srv.port);
        ws2 = await connect('ws://127.0.0.1:' + srv.port + '?token=secret');
        const w1 = await waitFor(ws1, m => m.type === 'welcome', 'ws1 welcome');
        const w2 = await waitFor(ws2, m => m.type === 'welcome', 'ws2 welcome');
        assert.equal(w1.type, 'welcome');
        assert.equal(w2.type, 'welcome');

        // Unauthorized client gets an error
        ws1.send(JSON.stringify({ v: 1, type: 'input', id: 'x1', message: 'BAD_ent' }));
        const err = await waitFor(ws1, m => m.type === 'error', 'ws1 unauthorized error');
        assert.equal(err.type, 'error');
        assert.equal(err.error, 'unauthorized');

        // Authorized client gets ack, multiple clients can be connected at once
        ws2.send(JSON.stringify({ v: 1, type: 'input', id: 'a1', message: 'ABC_ent', token: 'secret' }));
        const ack = await waitFor(ws2, m => m.type === 'ack' && m.id === 'a1', 'ws2 ack');
        assert.ok(ack && ack.ok === true);
        const info = srv.info();
        assert.equal(info.clients, 2);
        assert.equal(info.inputCount, 1);
    } finally {
        try { if (ws1) ws1.terminate(); } catch (e) { /* ignore */ }
        try { if (ws2) ws2.terminate(); } catch (e) { /* ignore */ }
        srv.close();
    }
});
