/*
 * Just Scan - offline-first multi-transport layer
 * Transports: LAN WebSocket bridges (multiple, auto-reconnect), Web Serial, Web Bluetooth (BLE UART),
 * Firebase Realtime Database command queue for the Just Scan desktop background agent, plus the
 * legacy ntfy.sh cloud relay as a last-resort fallback. Messages are queued while offline
 * and flushed as soon as any local transport connects (or the device is back online).
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.JSTransport = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const DEFAULT_NTFY_BASE = 'https://ntfy.sh/';
    const DEFAULT_FIREBASE_ROOT = 'https://just-scan-19ce1-default-rtdb.firebaseio.com';
    const SPECIAL_KEYS = { enter: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab', backspace: 'Backspace', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', delete: 'Delete', space: 'Space' };
    for (let i = 1; i <= 12; i++) SPECIAL_KEYS['f' + i] = 'F' + i;

    const DEFAULT_CONFIG = {
        channels: { lan: true, serial: true, bluetooth: true, firebase: true, ntfy: true },
        bridges: [],
        serial: { baudRate: 9600 },
        bluetooth: { service: '6e400001-b5a3-f393-e0a9-e50e24dcca9e', tx: '6e400002-b5a3-f393-e0a9-e50e24dcca9e' },
        firebaseRoot: DEFAULT_FIREBASE_ROOT
    };

    function clone(obj) { return JSON.parse(JSON.stringify(obj)); }

    function mergeConfig(base, extra) {
        const out = clone(base);
        if (!extra || typeof extra !== 'object') return out;
        if (extra.channels) Object.assign(out.channels, extra.channels);
        if (Array.isArray(extra.bridges)) out.bridges = extra.bridges.filter(b => b && b.url).map(b => ({ url: normalizeBridgeUrl(b.url), name: b.name || b.url, token: b.token || '' }));
        if (extra.serial) Object.assign(out.serial, extra.serial);
        if (extra.bluetooth) Object.assign(out.bluetooth, extra.bluetooth);
        if (typeof extra.firebaseRoot === 'string' && extra.firebaseRoot.trim()) out.firebaseRoot = extra.firebaseRoot.trim();
        return out;
    }

    function firebaseBase(cfg) { return String((cfg && cfg.firebaseRoot) || DEFAULT_FIREBASE_ROOT).trim().replace(/\/+$/, ''); }
    function firebaseCommandsUrl(cfg, phone) { return firebaseBase(cfg) + '/desktop/' + encodeURIComponent(phone) + '/commands.json'; }
    function firebaseStatusUrl(cfg, phone) { return firebaseBase(cfg) + '/desktop/' + encodeURIComponent(phone) + '/status.json'; }

    function normalizeBridgeUrl(input) {
        let u = String(input || '').trim();
        if (!u) return '';
        if (/^https?:\/\//i.test(u)) u = u.replace(/^http/i, 'ws');
        if (!/^wss?:\/\//i.test(u)) u = 'ws://' + u;
        return u.replace(/\/+$/, '');
    }

    /** "123_ent" -> {text:"123", enter:true}; "enter"/"f8"/"esc" -> {key, special}; otherwise {text}. */
    function parseMessage(message) {
        const m = String(message == null ? '' : message);
        if (/_ent$/.test(m)) return { text: m.slice(0, -4), enter: true };
        const special = SPECIAL_KEYS[m.toLowerCase()];
        if (special) return { key: m.toLowerCase(), special: special };
        return { text: m, enter: false };
    }

    /** Convert an app message into raw bytes for a serial / Bluetooth-SPP wedge. */
    function toSerialString(message) {
        const p = parseMessage(message);
        if (p.key) {
            if (p.key === 'enter') return '\r';
            if (p.key === 'tab') return '\t';
            if (p.key === 'backspace') return '\b';
            if (p.key === 'esc' || p.key === 'escape') return '\x1b';
            return ''; // function/arrow keys cannot be represented over a serial wedge
        }
        return (p.text || '') + (p.enter ? '\r' : '');
    }

    function toBridgeFrame(message, token) {
        const frame = { v: 1, type: 'input', id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), ts: Date.now(), message: String(message == null ? '' : message) };
        if (token) frame.token = token;
        return frame;
    }

    // ---------------- LAN link (one WebSocket per bridge) ----------------
    function createLanLink(opts) {
        opts = opts || {};
        const WS = opts.WebSocket || (typeof WebSocket !== 'undefined' ? WebSocket : null);
        const setT = opts.setTimeout || setTimeout;
        const clearT = opts.clearTimeout || clearTimeout;
        const link = {
            url: opts.url, name: opts.name || opts.url, token: opts.token || '',
            status: 'disconnected', queue: [], ws: null, attempts: 0, timer: null, closedByUser: false, lastError: '',
            reconnectMin: opts.reconnectMin || 1000, reconnectMax: opts.reconnectMax || 15000,
            maxQueue: opts.maxQueue || 500, autoReconnect: opts.autoReconnect !== false,
            onStatus: opts.onStatus || function () {},
            _setStatus(s) { if (this.status === s) return; this.status = s; this.onStatus(s, this); },
            _wsUrl() {
                if (!this.token) return this.url;
                return this.url + (this.url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(this.token);
            },
            connect() {
                if (this.status === 'connected' || this.status === 'connecting' || !WS) return;
                this.closedByUser = false;
                this._setStatus('connecting');
                let ws;
                try { ws = new WS(this._wsUrl()); } catch (e) { this.lastError = String(e && e.message || e); this._scheduleReconnect(); return; }
                this.ws = ws;
                ws.onopen = () => {
                    this.attempts = 0;
                    this._setStatus('connected');
                    const q = this.queue.splice(0, this.queue.length);
                    q.forEach(f => { try { ws.send(JSON.stringify(f)); } catch (e) { /* ignore */ } });
                };
                ws.onmessage = (ev) => {
                    try {
                        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
                        if (msg && msg.type === 'error') this.lastError = String(msg.error || 'bridge error');
                        if (opts.onMessage) opts.onMessage(msg, this);
                    } catch (e) { /* ignore non-JSON */ }
                };
                ws.onerror = () => { this.lastError = 'connection error'; };
                ws.onclose = () => {
                    this.ws = null;
                    this._setStatus('disconnected');
                    if (!this.closedByUser) this._scheduleReconnect();
                };
            },
            _scheduleReconnect() {
                if (!this.autoReconnect || this.closedByUser) return;
                if (this.timer) return;
                this.attempts++;
                const delay = Math.min(this.reconnectMax, this.reconnectMin * Math.pow(2, Math.min(this.attempts - 1, 5)));
                this.timer = setT(() => { this.timer = null; if (!this.closedByUser) this.connect(); }, delay);
            },
            _rawSend(frame) {
                if (this.ws && this.ws.readyState === 1) {
                    try { this.ws.send(JSON.stringify(frame)); return true; } catch (e) { /* fall through */ }
                }
                return false;
            },
            send(message) {
                const frame = toBridgeFrame(message, this.token);
                if (this._rawSend(frame)) return true;
                if (this.queue.length >= this.maxQueue) this.queue.shift();
                this.queue.push(frame);
                this.connect();
                return false;
            },
            ping() { return this._rawSend({ v: 1, type: 'ping', ts: Date.now() }); },
            close() {
                this.closedByUser = true;
                if (this.timer) { clearT(this.timer); this.timer = null; }
                this.queue = [];
                if (this.ws) { try { this.ws.close(); } catch (e) { /* ignore */ } }
                this.ws = null;
                this._setStatus('disconnected');
            }
        };
        return link;
    }

    // ---------------- Transport manager ----------------
    function createManager(options) {
        options = options || {};
        let cfg = mergeConfig(DEFAULT_CONFIG, options.config);
        let store = options.store || null;
        let fetchImpl = options.fetch || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
        let WSImpl = options.WebSocket || (typeof WebSocket !== 'undefined' ? WebSocket : null);
        let ntfyBase = options.ntfyBase || DEFAULT_NTFY_BASE;
        let phoneGetter = options.getPhone || (() => null);
        let onlineImpl = options.isOnline || (() => (typeof navigator === 'undefined' || navigator.onLine !== false));
        let discoverImpl = options.discover || null;
        const linkOptions = { autoReconnect: options.autoReconnect !== false, reconnectMin: options.reconnectMin, reconnectMax: options.reconnectMax, WebSocket: WSImpl, setTimeout: options.setTimeout, clearTimeout: options.clearTimeout };

        const links = new Map(); // url -> LanLink
        let pending = [];
        let statusListeners = [];
        let serialPort = null, serialWriter = null, serialConnected = false, serialChain = Promise.resolve();
        let bleDevice = null, bleChar = null, bleConnected = false;
        let flushedAttached = false;

        function normalizePending(list) {
            if (!Array.isArray(list)) return [];
            return list.filter(it => it && it.message !== undefined).map(it => ({ message: String(it.message), ts: it.ts || Date.now(), attempts: it.attempts || 0 })).slice(-300);
        }
        function persistPending() {
            if (store && typeof store.setJSON === 'function') { try { store.setJSON('transport_pending', pending); } catch (e) { /* ignore */ } }
        }
        function enqueuePending(message) {
            pending.push({ message: String(message == null ? '' : message), ts: Date.now(), attempts: 0 });
            if (pending.length > 300) pending = pending.slice(-300);
            persistPending(); emitStatus();
        }

        function emitStatus() {
            const st = status();
            statusListeners.forEach(cb => { try { cb(st); } catch (e) { /* ignore */ } });
        }
        function status() {
            const lan = connectedLan().length;
            const serial = serialConnected;
            const bluetooth = bleConnected;
            const firebase = !!(cfg.channels.firebase && phoneGetter());
            const ntfy = !!(cfg.channels.ntfy && phoneGetter());
            const online = !!onlineImpl();
            let text, onlineState;
            if (cfg.channels.lan && lan > 0) { text = 'LAN متصل (' + lan + ') ●'; onlineState = true; }
            else if (cfg.channels.serial && serial) { text = 'Serial متصل ●'; onlineState = true; }
            else if (cfg.channels.bluetooth && bluetooth) { text = 'Bluetooth متصل ●'; onlineState = true; }
            else if (pending.length > 0) { text = 'غير متصل — ' + pending.length + ' بالانتظار'; onlineState = false; }
            else if (firebase && online) { text = 'جاهز (Firebase — الكمبيوتر) ●'; onlineState = true; }
            else if (ntfy && online) { text = 'جاهز (سحابة احتياطية) ●'; onlineState = true; }
            else { text = 'غير متصل — جاهز للعمل أوفلاين'; onlineState = false; }
            return { lan, lanTotal: links.size, serial, bluetooth, firebase, ntfy, pending: pending.length, online, text, connected: onlineState };
        }

        function connectedLan() {
            const out = [];
            links.forEach(l => { if (l.status === 'connected') out.push(l); });
            return out;
        }
        function hasLocalConnected() {
            if (cfg.channels.lan && connectedLan().length > 0) return true;
            if (cfg.channels.serial && serialConnected) return true;
            if (cfg.channels.bluetooth && bleConnected) return true;
            return false;
        }

        function saveConfig() {
            if (store && typeof store.setJSON === 'function') { try { store.setJSON('transport_config', cfg); } catch (e) { /* ignore */ } }
        }

        // ---- LAN bridges ----
        function addBridge(url, name, token, silent) {
            const u = normalizeBridgeUrl(url);
            if (!u) return null;
            if (links.has(u)) return links.get(u);
            const entry = { url: u, name: name || u, token: token || '' };
            if (!cfg.bridges.some(b => b.url === u)) cfg.bridges.push(entry);
            const link = createLanLink({ url: u, name: entry.name, token: entry.token, ...linkOptions, onStatus: (s) => { if (s === 'connected') flushPending(); emitStatus(); }, onMessage: (msg) => { if (msg && msg.type === 'welcome') { link.serverInfo = msg; emitStatus(); } } });
            links.set(u, link);
            if (!silent) saveConfig();
            link.connect();
            emitStatus();
            return link;
        }
        function removeBridge(url) {
            const u = normalizeBridgeUrl(url);
            const link = links.get(u);
            if (link) { link.close(); links.delete(u); }
            cfg.bridges = cfg.bridges.filter(b => normalizeBridgeUrl(b.url) !== u);
            saveConfig(); emitStatus();
        }
        function reconnectAll() { links.forEach(l => { l.closedByUser = false; if (l.status === 'disconnected') l.connect(); }); }

        // ---- Message routing ----
        function tryLocal(message) {
            const res = { lan: 0, serial: false, bluetooth: false };
            if (cfg.channels.lan) {
                connectedLan().forEach(l => { if (l.send(message)) res.lan++; });
            }
            if (!res.lan && cfg.channels.serial && serialConnected) res.serial = writeSerial(message);
            if (!res.lan && !res.serial && cfg.channels.bluetooth && bleConnected) res.bluetooth = writeBluetooth(message);
            return res;
        }
        function tryNtfy(message, requeueOnFail) {
            const phone = phoneGetter();
            if (!phone || !fetchImpl || !cfg.channels.ntfy) return Promise.resolve(false);
            const url = ntfyBase + encodeURIComponent('voltir_' + phone);
            return Promise.resolve().then(() => fetchImpl(url, { method: 'POST', body: String(message == null ? '' : message) })).then(res => {
                if (res && res.ok === false) throw new Error('ntfy ' + res.status);
                return true;
            }).catch(() => {
                if (requeueOnFail) enqueuePending(message);
                return false;
            });
        }
        function tryFirebase(message, requeueOnFail) {
            const phone = phoneGetter();
            if (!phone || !fetchImpl || !cfg.channels.firebase) return Promise.resolve(false);
            const url = firebaseCommandsUrl(cfg, phone);
            const body = JSON.stringify({
                message: String(message == null ? '' : message),
                ts: Date.now(),
                id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
                from: 'mobile'
            });
            return Promise.resolve().then(() => fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).then(res => {
                if (res && res.ok === false) throw new Error('firebase ' + res.status);
                return true;
            }).catch(() => {
                if (requeueOnFail) enqueuePending(message);
                return false;
            });
        }
        // Cloud delivery order: Firebase (desktop agent) first, legacy ntfy relay as fallback.
        async function deliverCloud(message, requeueOnFail) {
            if (!phoneGetter() || !fetchImpl) {
                if (requeueOnFail) enqueuePending(message);
                return { firebase: false, ntfy: false };
            }
            if (cfg.channels.firebase && await tryFirebase(message, false)) return { firebase: true, ntfy: false };
            if (cfg.channels.ntfy && await tryNtfy(message, false)) return { firebase: false, ntfy: true };
            if (requeueOnFail) enqueuePending(message);
            return { firebase: false, ntfy: false };
        }

        function send(message) {
            const local = tryLocal(message);
            if (local.lan || local.serial || local.bluetooth) {
                emitStatus();
                return { ...local, firebase: false, ntfy: false, queued: false };
            }
            if (phoneGetter() && fetchImpl && (cfg.channels.firebase || cfg.channels.ntfy)) {
                const firebaseFirst = !!cfg.channels.firebase;
                deliverCloud(message, true);
                return { lan: 0, serial: false, bluetooth: false, firebase: firebaseFirst, ntfy: !firebaseFirst, queued: false };
            }
            enqueuePending(message);
            return { lan: 0, serial: false, bluetooth: false, firebase: false, ntfy: false, queued: true };
        }

        function flushPending() {
            let progress = true;
            while (progress && pending.length) {
                progress = false;
                const local = tryLocal(pending[0].message);
                if (local.lan || local.serial || local.bluetooth) { pending.shift(); progress = true; }
            }
            persistPending(); emitStatus();
        }
        async function flushViaNtfy() {
            if (!(phoneGetter() && onlineImpl() && (cfg.channels.firebase || cfg.channels.ntfy))) return 0;
            if (hasLocalConnected()) { flushPending(); return 0; }
            const items = pending.splice(0, pending.length);
            persistPending();
            let ok = 0;
            for (const it of items) {
                const r = await deliverCloud(it.message, false);
                if (r.firebase || r.ntfy) ok++; else pending.push(it);
            }
            if (pending.length) { pending.sort((a, b) => (a.ts || 0) - (b.ts || 0)); persistPending(); }
            emitStatus();
            return ok;
        }

        // ---- Web Serial ----
        async function connectSerial() {
            const nav = typeof navigator !== 'undefined' ? navigator : null;
            if (!nav || !nav.serial) throw new Error('Web Serial غير مدعوم في هذه البيئة — استخدم جسر LAN بدلاً منه.');
            if (serialConnected) return true;
            const port = await nav.serial.requestPort();
            await port.open({ baudRate: Number(cfg.serial.baudRate) || 9600 });
            serialPort = port;
            serialWriter = port.writable.getWriter();
            serialConnected = true;
            emitStatus();
            flushPending();
            return true;
        }
        function writeSerial(message) {
            if (!serialConnected || !serialWriter) return false;
            const s = toSerialString(message);
            if (!s) return false;
            const data = new TextEncoder().encode(s);
            serialChain = serialChain.then(() => serialWriter.write(data)).catch(() => {
                serialConnected = false; serialPort = null; serialWriter = null; emitStatus();
            });
            return true;
        }
        async function disconnectSerial() {
            serialConnected = false;
            try { if (serialWriter) serialWriter.releaseLock(); } catch (e) { /* ignore */ }
            try { if (serialPort) await serialPort.close(); } catch (e) { /* ignore */ }
            serialWriter = null; serialPort = null; emitStatus();
        }

        // ---- Web Bluetooth (BLE UART) ----
        async function connectBluetooth() {
            const nav = typeof navigator !== 'undefined' ? navigator : null;
            if (!nav || !nav.bluetooth) throw new Error('Web Bluetooth غير مدعوم في هذه البيئة.');
            if (bleConnected) return true;
            const device = await nav.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: [cfg.bluetooth.service] });
            const server = await device.gatt.connect();
            const service = await server.getPrimaryService(cfg.bluetooth.service);
            const ch = await service.getCharacteristic(cfg.bluetooth.tx);
            bleDevice = device; bleChar = ch; bleConnected = true;
            device.addEventListener('gattserverdisconnected', () => { bleConnected = false; bleChar = null; emitStatus(); });
            emitStatus();
            flushPending();
            return true;
        }
        function writeBluetooth(message) {
            if (!bleConnected || !bleChar) return false;
            const s = toSerialString(message);
            if (!s) return false;
            const data = new TextEncoder().encode(s);
            Promise.resolve().then(() => bleChar.writeValueWithoutResponse ? bleChar.writeValueWithoutResponse(data) : bleChar.writeValue(data)).catch(() => { bleConnected = false; emitStatus(); });
            return true;
        }
        async function disconnectBluetooth() {
            try { if (bleDevice && bleDevice.gatt && bleDevice.gatt.connected) bleDevice.gatt.disconnect(); } catch (e) { /* ignore */ }
            bleConnected = false; bleChar = null; bleDevice = null; emitStatus();
        }

        // ---- Discovery ----
        // When there is no desktop hooks (web/PWA on the phone), read the PC agent's presence record
        // from Firebase: it publishes its LAN WebSocket URLs so the phone can prefer a direct local link.
        function discoverViaFirebase() {
            const phone = phoneGetter();
            if (!phone || !fetchImpl) return Promise.resolve([]);
            const url = firebaseStatusUrl(cfg, phone);
            return Promise.resolve().then(() => fetchImpl(url, { cache: 'no-store' })).then(res => {
                if (!res || res.ok === false) return [];
                return Promise.resolve(res.json()).then(st => {
                    if (!st || st.online === false || !st.lan) return [];
                    const urls = Array.isArray(st.lan.urls) ? st.lan.urls.map(u => normalizeBridgeUrl(u)).filter(Boolean) : [];
                    if (!urls.length) return [];
                    return [{ name: 'Just Scan — ' + (st.device || phone), urls, source: 'firebase' }];
                });
            }).catch(() => []);
        }
        function discover(timeoutMs) {
            if (discoverImpl) return Promise.resolve(discoverImpl(timeoutMs));
            if (typeof window !== 'undefined' && window.JSDesktop && window.JSDesktop.discoverBridges) return window.JSDesktop.discoverBridges();
            if (typeof window !== 'undefined' && window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) return window.__TAURI__.core.invoke('discover_bridges');
            return discoverViaFirebase();
        }

        // ---- Lifecycle ----
        function init(runtime) {
            runtime = runtime || {};
            if (runtime.store) store = runtime.store;
            if (runtime.fetch) fetchImpl = runtime.fetch;
            if (runtime.getPhone) phoneGetter = runtime.getPhone;
            if (runtime.WebSocket) { WSImpl = runtime.WebSocket; linkOptions.WebSocket = WSImpl; }
            if (runtime.autoReconnect !== undefined) linkOptions.autoReconnect = runtime.autoReconnect;
            if (store && typeof store.getJSON === 'function') {
                cfg = mergeConfig(DEFAULT_CONFIG, store.getJSON('transport_config', {}));
                pending = normalizePending(store.getJSON('transport_pending', []));
            }
            links.forEach(l => l.close());
            links.clear();
            cfg.bridges.forEach(b => addBridge(b.url, b.name, b.token, true));
            if (typeof window !== 'undefined' && window.addEventListener && !flushedAttached) {
                flushedAttached = true;
                window.addEventListener('online', () => { flushPending(); flushViaNtfy(); });
            }
            emitStatus();
            return manager;
        }
        function destroy() {
            links.forEach(l => l.close());
            links.clear();
            pending = [];
        }

        const manager = {
            init, destroy, addBridge, removeBridge, reconnectAll, discover, send, flushPending, flushViaNtfy,
            connectSerial, disconnectSerial, connectBluetooth, disconnectBluetooth,
            status, onStatus(cb) { statusListeners.push(cb); return () => { statusListeners = statusListeners.filter(f => f !== cb); }; },
            getConfig() { return clone(cfg); },
            setChannel(name, on) { if (name in cfg.channels) { cfg.channels[name] = !!on; saveConfig(); emitStatus(); if (on) { flushPending(); } } },
            setFirebaseRoot(root) { if (typeof root === 'string' && root.trim()) { cfg.firebaseRoot = root.trim(); saveConfig(); } },
            setBaudRate(baud) { cfg.serial.baudRate = Number(baud) || 9600; saveConfig(); },
            getBridges() { return Array.from(links.values()).map(l => ({ url: l.url, name: l.name, status: l.status, lastError: l.lastError })); },
            getPending() { return pending.slice(); },
            _links: links
        };
        return manager;
    }

    return { DEFAULT_CONFIG, DEFAULT_FIREBASE_ROOT, parseMessage, toSerialString, toBridgeFrame, normalizeBridgeUrl, mergeConfig, createLanLink, createManager, create: createManager };
});
