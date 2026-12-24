'use strict';

/*
 * Just Scan desktop agent (framework-free, testable).
 *
 * Responsibilities:
 *  - Sign in once with the mobile-created Firebase account (users/<phone>), then keep a local session.
 *  - Receive commands for that account from any enabled connection method and type them into the PC:
 *      internet  -> Firebase RTDB command stream (SSE) + presence/status publishing
 *      lan       -> local WebSocket bridge (ws://<ip>:8765) advertised via mDNS
 *      bluetooth -> paired Bluetooth SPP / serial COM port reader (optional serialport dependency)
 *      auto      -> periodic LAN discovery scan + automatic Bluetooth COM port selection
 *  - Emit a compact state snapshot for the tray/status popup.
 */

const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const fb = require('./firebase');
const serverMod = require('./server');
const remoteMod = require('./remote');
const { createKeyboardSink } = require('./keyboard');

let SerialPort = null;
try { ({ SerialPort } = require('serialport')); } catch (e) { SerialPort = null; }

const VERSION = serverMod.VERSION;

const DEFAULT_SETTINGS = {
    version: 2,
    session: null,
    channels: { internet: true, lan: true, bluetooth: true, auto: true },
    lan: { port: 8765, token: '' },
    bluetooth: { port: '', baudRate: 9600 },
    autoLaunch: true
};

function clone(obj) { return JSON.parse(JSON.stringify(obj)); }

function mergeSettings(saved) {
    const out = clone(DEFAULT_SETTINGS);
    if (!saved || typeof saved !== 'object') return out;
    if (saved.session && typeof saved.session === 'object' && saved.session.phone) {
        out.session = {
            phone: String(saved.session.phone),
            name: String(saved.session.name || ''),
            expiry: String(saved.session.expiry == null ? '' : saved.session.expiry),
            loggedInAt: Number(saved.session.loggedInAt) || 0
        };
    }
    if (saved.channels && typeof saved.channels === 'object') {
        Object.keys(out.channels).forEach(k => { if (k in saved.channels) out.channels[k] = !!saved.channels[k]; });
    }
    if (saved.lan && typeof saved.lan === 'object') {
        if (Number(saved.lan.port) > 0) out.lan.port = Number(saved.lan.port);
        if (typeof saved.lan.token === 'string') out.lan.token = saved.lan.token;
    }
    if (saved.bluetooth && typeof saved.bluetooth === 'object') {
        if (typeof saved.bluetooth.port === 'string') out.bluetooth.port = saved.bluetooth.port;
        if (Number(saved.bluetooth.baudRate) > 0) out.bluetooth.baudRate = Number(saved.bluetooth.baudRate);
    }
    if (typeof saved.autoLaunch === 'boolean') out.autoLaunch = saved.autoLaunch;
    return out;
}

function expiryInfo(expiry, nowMs) {
    const s = String(expiry == null ? '' : expiry).trim();
    if (!s) return { ts: 0, expired: false };
    const ts = /^\d+$/.test(s) ? parseInt(s, 10) : Date.parse(s);
    if (!Number.isFinite(ts) || ts <= 0) return { ts: 0, expired: false };
    return { ts, expired: ts <= (nowMs || Date.now()) };
}

function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function createAgent(options) {
    options = options || {};
    const emitter = new EventEmitter();
    const fetchImpl = options.fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    const rootUrl = fb.cleanRoot(options.rootUrl || process.env.JUSTSCAN_FIREBASE_ROOT || fb.DEFAULT_ROOT);
    const version = options.version || VERSION;
    const logger = typeof options.log === 'function' ? options.log : function () {};
    const userDataDir = options.userDataDir || path.join(os.tmpdir(), 'just-scan-agent');
    const platform = options.platform || process.platform;
    const saveCb = typeof options.save === 'function' ? options.save : function () {};
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const lanBasePort = Number(options.lanPort || process.env.JUSTSCAN_BRIDGE_PORT || 8765) || 8765;
    const mdnsEnabled = options.mdns !== false;
    const discoverImpl = options.discoverBridges || serverMod.discoverBridges;
    const commandMaxAgeMs = options.commandMaxAgeMs === undefined ? 120000 : Number(options.commandMaxAgeMs);
    const serialPortImpl = options.SerialPort !== undefined ? options.SerialPort : SerialPort;
    const autoScanMs = Number(options.autoScanMs) || 25000;
    const presenceMs = Number(options.presenceMs) || 25000;
    const accountRefreshMs = Number(options.accountRefreshMs) || 300000;
    const reconnectMin = options.reconnectMin === undefined ? 1500 : Number(options.reconnectMin);
    const reconnectMax = options.reconnectMax === undefined ? 20000 : Number(options.reconnectMax);
    const remoteEnabled = options.remote !== false && typeof options.captureScreen === 'function';

    let settings = mergeSettings(options.settings || {});
    let started = false;
    let sink = options.sink || null;
    let accountTimer = null;
    let lastCommand = { message: '', source: '', at: 0, count: 0 };

    const rt = {
        internet: { watcher: null, processor: null, connected: false, error: '', presenceTimer: null, presenceInFlight: false, presenceTimer2: null, remote: null, remoteWatcher: null, remoteConnected: false, remoteError: '' },
        lan: { desired: false, running: false, port: lanBasePort, clients: 0, urls: [], addresses: [], info: null, server: null, error: '', gen: 0, chain: Promise.resolve() },
        bluetooth: { enabled: false, supported: !!serialPortImpl, port: settings.bluetooth.port || '', connected: false, ports: [], error: '', serial: null, buffer: '', opening: false, retryTimer: null, flushTimer: null },
        auto: { enabled: false, discovered: [], scanning: false, timer: null, initialTimer: null }
    };

    function persist() {
        try { saveCb(getSettings()); } catch (e) { logger('settings save failed:', e && e.message); }
    }
    function getSettings() { return clone(settings); }

    function ensureSink() {
        if (!sink) sink = createKeyboardSink({ platform, userDataDir, logger });
        if (sink && typeof sink.warmUp === 'function') { try { sink.warmUp(); } catch (e) { /* ignore */ } }
        return sink;
    }

    function overallOnline() {
        if (!settings.session) return false;
        if (settings.channels.internet && rt.internet.connected) return true;
        if (settings.channels.lan && rt.lan.clients > 0) return true;
        if (settings.channels.bluetooth && rt.bluetooth.connected) return true;
        return false;
    }

    // ---------------- Presence (Firebase status.json for the phone) ----------------
    async function writePresence(forceOffline) {
        const s = settings.session;
        if (!s || !fetchImpl) return false;
        if (!forceOffline && !settings.channels.internet) return false;
        if (rt.internet.presenceInFlight) return false;
        const payload = forceOffline
            ? { online: false, lastSeen: now(), version, device: os.hostname() }
            : {
                online: overallOnline(), lastSeen: now(), version, device: os.hostname(), remote: remoteEnabled,
                channels: { internet: !!rt.internet.connected, lan: !!rt.lan.running, bluetooth: !!rt.bluetooth.connected },
                lan: (settings.channels.lan && rt.lan.running) ? { port: rt.lan.port, urls: rt.lan.urls.slice() } : null
            };
        rt.internet.presenceInFlight = true;
        try {
            const r = await fb.setPresence({ rootUrl, fetchImpl, phone: s.phone, status: payload, timeoutMs: 8000 });
            return !!(r && r.ok);
        } catch (e) {
            return false;
        } finally {
            rt.internet.presenceInFlight = false;
        }
    }
    function schedulePresence(delay) {
        if (!settings.session || !settings.channels.internet || !rt.internet.connected) return;
        if (rt.internet.presenceTimer2) return; // throttle: at most one queued write
        rt.internet.presenceTimer2 = setTimeout(() => { rt.internet.presenceTimer2 = null; writePresence(false).catch(() => {}); }, delay === undefined ? 600 : delay);
        if (rt.internet.presenceTimer2.unref) rt.internet.presenceTimer2.unref();
    }

    function publicState() {
        const s = settings.session;
        const online = overallOnline();
        let account = null;
        if (s) {
            const exp = expiryInfo(s.expiry, now());
            account = { phone: s.phone, name: s.name || '', expiry: String(s.expiry || ''), expired: exp.expired, expiryTs: exp.ts };
        }
        const internetEnabled = !!settings.channels.internet;
        const lanEnabled = !!settings.channels.lan;
        const btEnabled = !!settings.channels.bluetooth;
        const autoEnabled = !!settings.channels.auto;

        const internetDetail = !internetEnabled ? 'معطّل'
            : rt.internet.connected ? 'متصل — يستقبل الأوامر عبر Firebase'
                : (rt.internet.error ? 'تعذر الاتصال: ' + rt.internet.error : 'جاري الاتصال...');
        const lanDetail = !lanEnabled ? 'معطّل'
            : rt.lan.running ? (rt.lan.clients > 0 ? 'متصل (' + rt.lan.clients + ' جهاز)' : 'الخادم يعمل — بانتظار اتصال الموبايل')
                : (rt.lan.error ? 'تعذر التشغيل: ' + rt.lan.error : 'جاري التشغيل...');
        const btDetail = !rt.bluetooth.supported ? 'غير متاح — مكتبة serialport غير مثبتة'
            : !btEnabled ? 'معطّل'
                : rt.bluetooth.connected ? 'متصل على ' + rt.bluetooth.port
                    : (rt.bluetooth.error ? rt.bluetooth.error : (rt.bluetooth.port ? 'جاري الاتصال بـ ' + rt.bluetooth.port + '...' : 'اختر منفذ Bluetooth / COM'));
        let autoDetail;
        if (!autoEnabled) autoDetail = 'معطّل';
        else {
            const parts = [rt.lan.running ? 'إعلان mDNS نشط' : 'الإعلان يحتاج الشبكة المحلية'];
            if (rt.auto.discovered.length) parts.push('وجد ' + rt.auto.discovered.length + ' جسر آخر');
            if (rt.bluetooth.supported) parts.push('يفحص منافذ Bluetooth');
            autoDetail = parts.join(' — ');
        }
        let statusSub;
        if (online) statusSub = 'جاهز لاستقبال الأوامر من الموبايل';
        else if (!internetEnabled && !lanEnabled && !btEnabled) statusSub = 'كل طرق التوصيل معطّلة';
        else if (rt.lan.running && !rt.internet.connected) statusSub = 'الخادم المحلي جاهز — بانتظار اتصال الموبايل';
        else if (internetEnabled && rt.internet.connected) statusSub = 'متصل بالإنترنت — بانتظار الأوامر';
        else statusSub = 'لا يوجد اتصال — جاري إعادة المحاولة';

        return {
            signedIn: !!s,
            account,
            online,
            statusText: online ? 'متصل' : 'غير متصل',
            statusSub,
            channels: {
                internet: { enabled: internetEnabled, connected: !!(internetEnabled && rt.internet.connected), detail: internetDetail, error: rt.internet.error || '' },
                lan: {
                    enabled: lanEnabled, running: !!rt.lan.running, connected: !!(lanEnabled && rt.lan.running && rt.lan.clients > 0),
                    port: rt.lan.port, clients: rt.lan.clients, urls: rt.lan.urls.slice(), detail: lanDetail, error: rt.lan.error || ''
                },
                bluetooth: {
                    enabled: btEnabled, supported: !!rt.bluetooth.supported, connected: !!(btEnabled && rt.bluetooth.connected),
                    port: rt.bluetooth.port || '', ports: rt.bluetooth.ports.map(p => Object.assign({}, p)), detail: btDetail, error: rt.bluetooth.error || ''
                },
                auto: { enabled: autoEnabled, detail: autoDetail, discovered: rt.auto.discovered.map(d => ({ name: d.name, urls: (d.urls || []).slice() })) }
            },
            remote: { enabled: remoteEnabled, connected: !!(remoteEnabled && rt.internet.remoteConnected), active: !!(rt.internet.remote && rt.internet.remote.isActive()) },
            lastCommand: { message: lastCommand.message, source: lastCommand.source, at: lastCommand.at, count: lastCommand.count },
            version
        };
    }

    function emitChange() {
        schedulePresence(600);
        try { emitter.emit('state', publicState()); } catch (e) { logger('state listener error:', e && e.message); }
    }

    // ---------------- Command execution ----------------
    async function handleInput(message, source) {
        const msg = String(message == null ? '' : message).slice(0, fb.MAX_MESSAGE);
        if (!msg) return false;
        lastCommand = { message: msg, source: source || '', at: now(), count: lastCommand.count + 1 };
        emitChange();
        try {
            const s = ensureSink();
            if (s && typeof s.send === 'function') await s.send(msg);
        } catch (e) {
            logger('sink error:', e && e.message);
        }
        return true;
    }

    // ---------------- Internet channel (Firebase) ----------------
    function stopInternet() {
        const w = rt.internet.watcher;
        rt.internet.watcher = null;
        if (w) { try { w.stop(); } catch (e) { /* ignore */ } }
        const rw = rt.internet.remoteWatcher;
        rt.internet.remoteWatcher = null;
        if (rw) { try { rw.stop(); } catch (e) { /* ignore */ } }
        const rc = rt.internet.remote;
        rt.internet.remote = null;
        if (rc) { try { Promise.resolve(rc.stop()).catch(() => {}); } catch (e) { /* ignore */ } }
        rt.internet.remoteConnected = false;
        rt.internet.remoteError = '';
        rt.internet.processor = null;
        if (rt.internet.presenceTimer) { clearInterval(rt.internet.presenceTimer); rt.internet.presenceTimer = null; }
        if (rt.internet.presenceTimer2) { clearTimeout(rt.internet.presenceTimer2); rt.internet.presenceTimer2 = null; }
        rt.internet.connected = false;
        rt.internet.error = '';
    }
    function startInternet() {
        stopInternet();
        const s = settings.session;
        if (!s || !settings.channels.internet) return;
        rt.internet.processor = fb.createCommandProcessor({
            maxAgeMs: commandMaxAgeMs, now,
            execute: (message, meta) => handleInput(message, 'internet'),
            remove: (key) => fb.deleteCommand({ rootUrl, fetchImpl, phone: s.phone, key, timeoutMs: 8000 }),
            logger
        });
        let myWatcher = null;
        myWatcher = fb.createCommandWatcher({
            rootUrl, phone: s.phone, logger, reconnectMin, reconnectMax,
            onConnection: (ok, detail) => {
                if (rt.internet.watcher !== myWatcher) return;
                rt.internet.connected = !!ok;
                rt.internet.error = ok ? '' : String(detail || '');
                emitChange();
            },
            onCommands: (list) => {
                if (rt.internet.watcher !== myWatcher || !rt.internet.processor) return;
                rt.internet.processor.handle(list);
            }
        });
        rt.internet.watcher = myWatcher;
        try { myWatcher.start(); } catch (e) { rt.internet.error = String((e && e.message) || e); }
        if (remoteEnabled) {
            const controller = remoteMod.createRemoteController({
                rootUrl, phone: s.phone, fetchImpl, capture: options.captureScreen,
                mouseSink: options.mouseSink, platform, userDataDir, logger, version,
                width: options.remoteWidth, fps: options.remoteFps, quality: options.remoteQuality,
                requestTimeoutMs: options.remoteRequestTimeoutMs
            });
            rt.internet.remote = controller;
            controller.start();
            let myRemoteWatcher = null;
            myRemoteWatcher = remoteMod.createRemoteWatcher({
                rootUrl, phone: s.phone, logger, reconnectMin, reconnectMax,
                onConnection: (ok, detail) => {
                    if (rt.internet.remoteWatcher !== myRemoteWatcher) return;
                    rt.internet.remoteConnected = !!ok;
                    rt.internet.remoteError = ok ? '' : String(detail || '');
                    emitChange();
                },
                onUpdate: (state, changed, meta) => {
                    if (rt.internet.remoteWatcher !== myRemoteWatcher || !rt.internet.remote) return;
                    const wasActive = rt.internet.remote.isActive();
                    rt.internet.remote.applyState(state, { changed, initial: !!(meta && meta.initial) });
                    if (wasActive !== rt.internet.remote.isActive() || (meta && meta.initial)) emitChange();
                }
            });
            rt.internet.remoteWatcher = myRemoteWatcher;
            try { myRemoteWatcher.start(); } catch (e) { rt.internet.remoteError = String((e && e.message) || e); }
        }
        rt.internet.presenceTimer = setInterval(() => { if (rt.internet.connected) writePresence(false).catch(() => {}); }, presenceMs);
        if (rt.internet.presenceTimer.unref) rt.internet.presenceTimer.unref();
    }

    // ---------------- LAN channel (local WebSocket bridge) ----------------
    function queueLan(fn) {
        rt.lan.chain = rt.lan.chain.then(fn).catch(e => logger('lan op failed:', e && e.message));
        return rt.lan.chain;
    }
    function closeLanServer() {
        if (rt.lan.server) { try { rt.lan.server.close(); } catch (e) { /* ignore */ } rt.lan.server = null; }
        rt.lan.running = false; rt.lan.clients = 0; rt.lan.urls = []; rt.lan.addresses = []; rt.lan.info = null;
    }
    function startLan() {
        rt.lan.desired = true;
        if (!settings.session || !settings.channels.lan) { rt.lan.desired = false; closeLanServer(); return Promise.resolve(); }
        rt.lan.error = '';
        return queueLan(async () => {
            closeLanServer();
            if (!rt.lan.desired || !settings.session || !settings.channels.lan) return;
            const gen = ++rt.lan.gen;
            let srv = null;
            try {
                srv = await serverMod.createBridgeServer({
                    port: lanBasePort, host: '0.0.0.0', token: settings.lan.token || process.env.JUSTSCAN_TOKEN || '',
                    mdns: mdnsEnabled,
                    onInput: (message) => handleInput(message, 'lan'),
                    onClientsChange: (count) => {
                        rt.lan.clients = count;
                        if (rt.lan.server) { try { rt.lan.info = rt.lan.server.info(); } catch (e) { /* ignore */ } }
                        emitChange();
                    },
                    logger
                });
            } catch (e) {
                rt.lan.error = String((e && e.message) || e);
            }
            if (srv && (gen !== rt.lan.gen || !rt.lan.desired || !settings.session || !settings.channels.lan)) {
                try { srv.close(); } catch (e) { /* ignore */ }
                srv = null;
            }
            if (srv) {
                rt.lan.server = srv; rt.lan.port = srv.port; rt.lan.info = srv.info();
                rt.lan.urls = rt.lan.info.urls || []; rt.lan.addresses = rt.lan.info.addresses || [];
                rt.lan.running = true; rt.lan.clients = (srv.state && srv.state.clients) || 0; rt.lan.error = '';
            } else {
                rt.lan.running = false;
            }
            if (rt.lan.desired) emitChange();
        });
    }
    function stopLan() {
        rt.lan.desired = false; rt.lan.gen++;
        return queueLan(async () => { closeLanServer(); emitChange(); });
    }

    // ---------------- Bluetooth / serial COM channel ----------------
    function serialList() {
        if (!serialPortImpl || typeof serialPortImpl.list !== 'function') return Promise.resolve([]);
        return Promise.resolve().then(() => serialPortImpl.list()).catch(e => { rt.bluetooth.error = String((e && e.message) || e); return []; });
    }
    async function refreshPorts(emit) {
        const list = await serialList();
        rt.bluetooth.ports = (Array.isArray(list) ? list : []).map(p => ({
            path: String(p.path || ''),
            manufacturer: String(p.manufacturer || ''),
            friendlyName: String(p.friendlyName || p.pnpId || ''),
            pnpId: String(p.pnpId || ''),
            bluetooth: /bluetooth|bthenum|rfcomm|bth/i.test([p.path, p.manufacturer, p.friendlyName, p.pnpId].join(' '))
        })).filter(p => p.path);
        if (settings.session && settings.channels.bluetooth && settings.channels.auto && !settings.bluetooth.port && !rt.bluetooth.opening && !rt.bluetooth.serial) {
            const cand = rt.bluetooth.ports.find(p => p.bluetooth);
            if (cand) {
                settings.bluetooth.port = cand.path; rt.bluetooth.port = cand.path; persist();
                startBluetooth();
            }
        }
        if (emit !== false) emitChange();
        return rt.bluetooth.ports;
    }
    function scheduleBluetoothRetry() {
        if (rt.bluetooth.retryTimer) return;
        if (!settings.session || !settings.channels.bluetooth || !settings.bluetooth.port || !serialPortImpl) return;
        rt.bluetooth.retryTimer = setTimeout(() => {
            rt.bluetooth.retryTimer = null;
            if (settings.session && settings.channels.bluetooth && settings.bluetooth.port && !rt.bluetooth.serial && !rt.bluetooth.opening) openSerialPort(settings.bluetooth.port);
        }, 5000);
        if (rt.bluetooth.retryTimer.unref) rt.bluetooth.retryTimer.unref();
    }
    function onSerialData(sp, buf) {
        if (rt.bluetooth.serial !== sp) return;
        rt.bluetooth.buffer += Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
        if (rt.bluetooth.buffer.length > 8192) rt.bluetooth.buffer = rt.bluetooth.buffer.slice(-4096);
        const parts = rt.bluetooth.buffer.split(/\r\n|\n|\r/);
        rt.bluetooth.buffer = parts.pop() || '';
        parts.forEach(line => { const msg = line.replace(/^\uFEFF/, ''); if (msg) handleInput(msg, 'bluetooth'); });
        if (rt.bluetooth.flushTimer) { clearTimeout(rt.bluetooth.flushTimer); rt.bluetooth.flushTimer = null; }
        if (rt.bluetooth.buffer) {
            rt.bluetooth.flushTimer = setTimeout(() => {
                rt.bluetooth.flushTimer = null;
                const pending = rt.bluetooth.buffer.replace(/^\uFEFF/, '');
                rt.bluetooth.buffer = '';
                if (pending) handleInput(pending, 'bluetooth');
            }, 180);
            if (rt.bluetooth.flushTimer.unref) rt.bluetooth.flushTimer.unref();
        }
    }
    function openSerialPort(portPath) {
        return new Promise((resolve) => {
            if (!serialPortImpl || !portPath) return resolve(false);
            rt.bluetooth.opening = true;
            let sp;
            try {
                sp = new serialPortImpl({ path: portPath, baudRate: Number(settings.bluetooth.baudRate) || 9600, autoOpen: false });
            } catch (e) {
                rt.bluetooth.opening = false; rt.bluetooth.connected = false; rt.bluetooth.error = String((e && e.message) || e);
                emitChange(); return resolve(false);
            }
            rt.bluetooth.serial = sp; rt.bluetooth.port = portPath; rt.bluetooth.error = '';
            sp.open((err) => {
                rt.bluetooth.opening = false;
                if (rt.bluetooth.serial !== sp) { try { if (sp.close) sp.close(() => {}); } catch (e) { /* ignore */ } return resolve(false); }
                if (err) {
                    rt.bluetooth.serial = null; rt.bluetooth.connected = false;
                    rt.bluetooth.error = 'تعذر فتح ' + portPath + ': ' + String((err && err.message) || err);
                    scheduleBluetoothRetry(); emitChange(); return resolve(false);
                }
                rt.bluetooth.connected = true; rt.bluetooth.error = ''; rt.bluetooth.buffer = '';
                emitChange(); resolve(true);
            });
            sp.on('data', (buf) => onSerialData(sp, buf));
            sp.on('error', (err) => { if (rt.bluetooth.serial === sp) { rt.bluetooth.error = String((err && err.message) || err); emitChange(); } });
            sp.on('close', () => {
                if (rt.bluetooth.serial !== sp) return;
                rt.bluetooth.serial = null; rt.bluetooth.connected = false; emitChange(); scheduleBluetoothRetry();
            });
        });
    }
    function stopBluetoothInternal() {
        rt.bluetooth.enabled = false;
        if (rt.bluetooth.retryTimer) { clearTimeout(rt.bluetooth.retryTimer); rt.bluetooth.retryTimer = null; }
        if (rt.bluetooth.flushTimer) { clearTimeout(rt.bluetooth.flushTimer); rt.bluetooth.flushTimer = null; }
        const sp = rt.bluetooth.serial;
        rt.bluetooth.serial = null; rt.bluetooth.connected = false; rt.bluetooth.buffer = ''; rt.bluetooth.opening = false;
        if (sp) {
            try { if (typeof sp.removeAllListeners === 'function') sp.removeAllListeners(); } catch (e) { /* ignore */ }
            try { if (sp.isOpen && typeof sp.close === 'function') sp.close(() => {}); } catch (e) { /* ignore */ }
        }
    }
    function startBluetooth() {
        stopBluetoothInternal();
        rt.bluetooth.supported = !!serialPortImpl;
        rt.bluetooth.port = settings.bluetooth.port || '';
        if (!settings.session || !settings.channels.bluetooth) { emitChange(); return Promise.resolve(false); }
        rt.bluetooth.enabled = true;
        if (!serialPortImpl) { emitChange(); return refreshPorts(true).then(() => false); }
        if (!rt.bluetooth.port) { emitChange(); return refreshPorts(true).catch(() => {}).then(() => false); }
        return openSerialPort(rt.bluetooth.port);
    }

    // ---------------- Auto discovery (LAN scan + Bluetooth port detection) ----------------
    function stopAuto() {
        if (rt.auto.timer) { clearInterval(rt.auto.timer); rt.auto.timer = null; }
        if (rt.auto.initialTimer) { clearTimeout(rt.auto.initialTimer); rt.auto.initialTimer = null; }
        rt.auto.enabled = false; rt.auto.discovered = [];
    }
    async function scanAuto() {
        if (!settings.session || !settings.channels.auto || rt.auto.scanning) return;
        rt.auto.scanning = true;
        try {
            if (serialPortImpl) await refreshPorts(false);
            if (settings.channels.lan && rt.lan.running && typeof discoverImpl === 'function') {
                let found = [];
                try { found = await discoverImpl(1200); } catch (e) { found = []; }
                const ownHost = os.hostname().toLowerCase();
                rt.auto.discovered = (Array.isArray(found) ? found : []).filter(f => {
                    if (!f) return false;
                    const name = String(f.name || '').toLowerCase();
                    if (name.indexOf(ownHost) >= 0) return false;
                    if (Array.isArray(f.urls) && f.urls.some(u => rt.lan.urls.indexOf(u) >= 0)) return false;
                    return true;
                }).map(f => ({ name: String(f.name || 'Just Scan Bridge'), urls: Array.isArray(f.urls) ? f.urls.slice() : [] }));
            }
            emitChange();
        } finally {
            rt.auto.scanning = false;
        }
    }
    function startAuto() {
        stopAuto();
        if (!settings.session || !settings.channels.auto) return;
        rt.auto.enabled = true;
        rt.auto.timer = setInterval(() => { scanAuto().catch(() => {}); }, autoScanMs);
        if (rt.auto.timer.unref) rt.auto.timer.unref();
        rt.auto.initialTimer = setTimeout(() => { rt.auto.initialTimer = null; scanAuto().catch(() => {}); }, 800);
        if (rt.auto.initialTimer.unref) rt.auto.initialTimer.unref();
    }

    // ---------------- Channel orchestration ----------------
    function applyAllChannels() {
        if (accountTimer) { clearInterval(accountTimer); accountTimer = null; }
        if (!started || !settings.session) {
            stopInternet();
            rt.lan.desired = false; rt.lan.gen++;
            queueLan(async () => { closeLanServer(); });
            stopBluetoothInternal();
            stopAuto();
            if (!options.sink) {
                if (sink && typeof sink.close === 'function') { try { sink.close(); } catch (e) { /* ignore */ } }
                sink = null;
            }
            emitChange();
            return;
        }
        ensureSink();
        if (settings.channels.internet) startInternet(); else stopInternet();
        if (settings.channels.lan) startLan(); else stopLan();
        if (settings.channels.bluetooth) startBluetooth(); else { stopBluetoothInternal(); }
        if (settings.channels.auto) startAuto(); else stopAuto();
        accountTimer = setInterval(() => { if (settings.session && settings.channels.internet) refreshAccount().catch(() => {}); }, accountRefreshMs);
        if (accountTimer.unref) accountTimer.unref();
        emitChange();
    }

    function applyChannel(name) {
        if (!started || !settings.session) { applyAllChannels(); return; }
        if (name === 'internet') { if (settings.channels.internet) startInternet(); else stopInternet(); }
        else if (name === 'lan') { if (settings.channels.lan) startLan(); else stopLan(); }
        else if (name === 'bluetooth') { if (settings.channels.bluetooth) startBluetooth(); else stopBluetoothInternal(); }
        else if (name === 'auto') { if (settings.channels.auto) startAuto(); else stopAuto(); }
        emitChange();
    }

    // ---------------- Auth / session ----------------
    async function login(phone, pass) {
        phone = String(phone == null ? '' : phone).trim();
        pass = String(pass == null ? '' : pass).trim();
        if (!phone || !pass) return { ok: false, error: 'missing', message: 'اكتب رقم الموبايل وكلمة المرور.' };
        if (!fetchImpl) return { ok: false, error: 'network', message: 'تعذر الاتصال بالإنترنت — تحقق من الاتصال وحاول تاني.' };
        const r = await fb.getUser({ rootUrl, fetchImpl, phone, timeoutMs: 10000 });
        if (!r.ok) {
            if (r.error === 'network') return { ok: false, error: 'network', message: 'تعذر الاتصال بالإنترنت — تحقق من الاتصال وحاول تاني.' };
            return { ok: false, error: 'server', message: 'تعذر قراءة بيانات الحساب من Firebase' + (r.status ? ' (HTTP ' + r.status + ')' : '') + '.' };
        }
        const user = r.user;
        if (!user || String(user.password == null ? '' : user.password) !== pass) {
            return { ok: false, error: 'bad-credentials', message: 'رقم الموبايل أو كلمة المرور غير صحيحة.' };
        }
        if (user.isBanned === true || user.isBanned === 'true') {
            return { ok: false, error: 'banned', message: 'هذا الحساب معطل مؤقتاً، راجع الإدارة.' };
        }
        settings.session = {
            phone,
            name: String(user.name || ''),
            expiry: String(user.expiryDate != null ? user.expiryDate : (user.expiry != null ? user.expiry : '')),
            loggedInAt: now()
        };
        persist();
        emitter.emit('login', { phone });
        if (started) applyAllChannels(); else emitChange();
        return { ok: true, state: publicState() };
    }

    function forceLogout(reason) {
        settings.session = null;
        persist();
        applyAllChannels();
        emitter.emit('logout', { reason: reason || 'logout' });
        return { ok: false, error: reason || 'logout' };
    }

    async function refreshAccount() {
        const s = settings.session;
        if (!s) return { ok: false, error: 'no-session' };
        const r = await fb.getUser({ rootUrl, fetchImpl, phone: s.phone, timeoutMs: 8000 });
        if (!r.ok) return { ok: false, error: r.error };
        const user = r.user;
        if (!user) return forceLogout('removed');
        if (user.isBanned === true || user.isBanned === 'true') return forceLogout('banned');
        if (!settings.session) return { ok: false, error: 'no-session' };
        let changed = false;
        const name = String(user.name || '');
        const expiry = String(user.expiryDate != null ? user.expiryDate : (user.expiry != null ? user.expiry : ''));
        if (name && name !== settings.session.name) { settings.session.name = name; changed = true; }
        if (expiry !== settings.session.expiry) { settings.session.expiry = expiry; changed = true; }
        if (changed) { persist(); emitChange(); }
        return { ok: true, changed };
    }

    async function logout() {
        if (settings.session && settings.channels.internet) {
            try { await Promise.race([writePresence(true), wait(900)]); } catch (e) { /* ignore */ }
        }
        settings.session = null;
        persist();
        applyAllChannels();
        return { ok: true };
    }

    // ---------------- Public API ----------------
    function start() {
        if (started) return;
        started = true;
        if (settings.session) applyAllChannels(); else emitChange();
    }

    async function shutdown() {
        if (settings.session && settings.channels.internet) {
            try { await Promise.race([writePresence(true), wait(900)]); } catch (e) { /* ignore */ }
        }
        started = false;
        applyAllChannels();
        await Promise.race([rt.lan.chain, wait(500)]);
    }

    async function setChannel(name, on) {
        if (!Object.prototype.hasOwnProperty.call(settings.channels, name)) return false;
        on = !!on;
        if (settings.channels[name] === on) return true;
        settings.channels[name] = on;
        persist();
        applyChannel(name);
        return true;
    }

    async function setBluetoothPort(port) {
        const p = String(port == null ? '' : port).trim();
        if (settings.bluetooth.port === p) return true;
        settings.bluetooth.port = p; rt.bluetooth.port = p;
        persist();
        if (started && settings.session && settings.channels.bluetooth) { stopBluetoothInternal(); startBluetooth(); }
        else emitChange();
        return true;
    }

    async function reconnect() {
        if (started && settings.session) applyAllChannels();
        else emitChange();
        return publicState();
    }

    async function listSerialPorts() {
        await refreshPorts(true);
        return rt.bluetooth.ports.map(p => Object.assign({}, p));
    }

    return {
        onState(cb) { emitter.on('state', cb); return () => emitter.off('state', cb); },
        on(event, cb) { emitter.on(event, cb); return () => emitter.off(event, cb); },
        login, logout, refreshAccount, start, shutdown, reconnect,
        setChannel, setBluetoothPort, listSerialPorts,
        getState: publicState,
        getSettings,
        isOnline: overallOnline
    };
}

module.exports = { createAgent, mergeSettings, expiryInfo, DEFAULT_SETTINGS };
