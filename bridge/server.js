'use strict';

/*
 * Just Scan Bridge - offline LAN WebSocket bridge (also embedded in the Electron desktop app).
 * - Accepts many scanner clients at the same time on ws://<lan-ip>:<port>
 * - Advertises _justscan._tcp via mDNS so desktop clients can discover it (bonjour-service)
 * - Output sinks (first available wins): Serial/COM (serialport, optional) -> Keyboard (nut-js, optional) -> log
 * - Optional shared token (?token=... or frame.token)
 *
 * Standalone: node bridge/server.js [--port 8765] [--serial COM3] [--baud 9600] [--keyboard] [--token secret]
 */

const http = require('http');
const os = require('os');
const { WebSocketServer } = require('ws');

const VERSION = '5.3.0';
const DEFAULT_PORT = 8765;
const SERVICE_TYPE = 'justscan';

let Bonjour = null;
try { ({ Bonjour } = require('bonjour-service')); } catch (e) { /* mDNS optional */ }
let SerialPort = null;
try { ({ SerialPort } = require('serialport')); } catch (e) { /* serial optional */ }

const SPECIAL_SERIAL = { enter: '\r', tab: '\t', backspace: '\b', esc: '\x1b', escape: '\x1b' };

function parseInput(message) {
    const m = String(message == null ? '' : message);
    if (/_ent$/.test(m)) return { text: m.slice(0, -4), enter: true };
    const lower = m.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(SPECIAL_SERIAL, lower) || /^f([1-9]|1[0-2])$/.test(lower) || ['up', 'down', 'left', 'right', 'delete', 'space'].indexOf(lower) >= 0) {
        return { key: lower };
    }
    return { text: m, enter: false };
}

function toSerialString(message) {
    const p = parseInput(message);
    if (p.key) return SPECIAL_SERIAL[p.key] || '';
    return (p.text || '') + (p.enter ? '\r' : '');
}

function nutKeyFor(nut, ch) {
    if (!nut || !nut.Key) return undefined;
    if (/[a-zA-Z]/.test(ch)) return nut.Key[ch.toUpperCase()];
    if (/[0-9]/.test(ch)) return nut.Key['Num' + ch] || nut.Key[ch];
    const map = { ' ': 'Space', '\r': 'Enter', '\n': 'Enter', '\t': 'Tab', '-': 'Minus', '.': 'Period', ',': 'Comma', '/': 'Slash', '_': 'Minus', ':': 'Semicolon' };
    return nut.Key[map[ch]];
}

function parseArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--port') out.port = parseInt(argv[++i], 10);
        else if (a === '--serial') out.serialPath = argv[++i];
        else if (a === '--baud') out.baudRate = parseInt(argv[++i], 10);
        else if (a === '--token') out.token = argv[++i];
        else if (a === '--keyboard') out.keyboard = true;
        else if (a === '--host') out.host = argv[++i];
        else if (a === '--help' || a === '-h') out.help = true;
    }
    return out;
}

function listenOn(server, host, startPort, attempts) {
    return new Promise((resolve, reject) => {
        let port = startPort;
        const tryListen = () => {
            const onError = (err) => {
                server.removeListener('listening', onListening);
                if (err && err.code === 'EADDRINUSE' && port < startPort + attempts - 1) { port++; setImmediate(tryListen); }
                else reject(err);
            };
            const onListening = () => { server.removeListener('error', onError); resolve(port); };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(port, host);
        };
        tryListen();
    });
}

/**
 * @param {object} options {port, host, serialPath, baudRate, keyboard, token, logger}
 * @returns {Promise<{port:number, host:string, info:Function, close:Function}>}
 */
async function createBridgeServer(options) {
    options = options || {};
    const host = options.host || '0.0.0.0';
    const token = options.token || '';
    const logger = typeof options.logger === 'function' ? options.logger : function () {};
    const startedAt = Date.now();

    const state = { serialReady: false, keyboardReady: false, inputCount: 0, lastInputAt: 0, port: 0, clients: 0 };
    let serialPort = null;
    let nut = null;
    let bonjour = null;
    let service = null;

    // ---- Sinks ----
    async function initSerial() {
        if (!options.serialPath) return;
        if (!SerialPort) { logger('serialport is not installed; serial sink disabled'); return; }
        await new Promise((resolve) => {
            try {
                serialPort = new SerialPort({ path: options.serialPath, baudRate: Number(options.baudRate) || 9600, autoOpen: false });
                serialPort.open((err) => {
                    if (err) { logger('serial open failed:', err.message); serialPort = null; state.serialReady = false; }
                    else { state.serialReady = true; logger('serial sink ready on', options.serialPath); }
                    resolve();
                });
                serialPort.on('error', (err) => { logger('serial error:', err.message); state.serialReady = false; });
                serialPort.on('close', () => { state.serialReady = false; });
            } catch (e) { logger('serial init failed:', e.message); resolve(); }
        });
    }
    function writeSerial(str) {
        return new Promise((resolve, reject) => {
            if (!serialPort || !state.serialReady) return reject(new Error('serial not ready'));
            serialPort.write(Buffer.from(str, 'utf8'), (err) => { if (err) reject(err); else serialPort.drain(() => resolve()); });
        });
    }
    async function initKeyboard() {
        if (!options.keyboard) return;
        try {
            nut = require('@nut-tree-fork/nut-js');
            await nut.keyboard.config.setValue?.(nut.KeyboardConfig.autoDelayMs, 5).catch(() => {});
            state.keyboardReady = true;
            logger('keyboard sink ready');
        } catch (e) { logger('keyboard sink unavailable (npm i @nut-tree-fork/nut-js):', e.message); nut = null; state.keyboardReady = false; }
    }
    async function typeWithKeyboard(message) {
        if (!nut) return;
        const p = parseInput(message);
        const special = { enter: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab', backspace: 'Backspace', up: 'Up', down: 'Down', left: 'Left', right: 'Right', delete: 'Delete', space: 'Space' };
        const specialKey = p.key ? (special[p.key] || (/^f\d+$/.test(p.key) ? p.key.toUpperCase() : '')) : '';
        if (specialKey && nut.Key[specialKey] !== undefined) { await nut.keyboard.type(nut.Key[specialKey]); return; }
        if (p.key) return; // unsupported key
        for (const ch of String(p.text || '')) {
            const k = nutKeyFor(nut, ch);
            if (k !== undefined) await nut.keyboard.type(k);
        }
        if (p.enter) await nut.keyboard.type(nut.Key.Enter);
    }

    async function applyInput(message) {
        state.inputCount++;
        state.lastInputAt = Date.now();
        let handled = false;
        if (typeof options.onInput === 'function') {
            handled = true;
            await options.onInput(message);
        }
        if (state.serialReady && serialPort) {
            const s = toSerialString(message);
            if (s) await writeSerial(s);
        } else if (state.keyboardReady && nut) {
            handled = true;
            await typeWithKeyboard(message);
        } else if (!handled) {
            logger('input:', String(message));
        }
    }

    // ---- HTTP + WebSocket ----
    let wss = null;
    function sendJson(ws, obj) { try { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch (e) { /* ignore */ } }
    function broadcast(obj) { if (!wss) return; wss.clients.forEach(c => sendJson(c, obj)); }

    const server = http.createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method === 'GET' && req.url && req.url.split('?')[0] === '/health') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ app: 'just-scan-bridge', version: VERSION, port: state.port, clients: state.clients, uptime: Math.round((Date.now() - startedAt) / 1000), tokenRequired: !!token }));
        }
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Just Scan Bridge');
    });

    wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
    wss.on('connection', (ws, req) => {
        let urlToken = '';
        try { urlToken = new URL(req.url, 'http://localhost').searchParams.get('token') || ''; } catch (e) { urlToken = ''; }
        ws.isAlive = true;
        ws.on('pong', () => { ws.isAlive = true; });
        state.clients = wss.clients.size;
        sendJson(ws, { type: 'welcome', server: 'Just Scan Bridge', version: VERSION, port: state.port, tokenRequired: !!token });
        broadcast({ type: 'clients', count: state.clients });
        if (typeof options.onClientsChange === 'function') { try { options.onClientsChange(state.clients); } catch (e) { /* ignore */ } }
        logger('client connected (' + state.clients + ' total)');

        ws.on('message', (raw) => {
            let msg;
            try { msg = JSON.parse(String(raw)); } catch (e) { return sendJson(ws, { type: 'error', error: 'bad-json' }); }
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'ping') return sendJson(ws, { type: 'pong', ts: msg.ts });
            if (msg.type === 'hello') return sendJson(ws, { type: 'welcome', server: 'Just Scan Bridge', version: VERSION, port: state.port, tokenRequired: !!token });
            if (msg.type === 'input') {
                if (token && msg.token !== token && urlToken !== token) return sendJson(ws, { type: 'error', id: msg.id, error: 'unauthorized' });
                const text = String(msg.message == null ? '' : msg.message).slice(0, 4096);
                applyInput(text)
                    .then(() => sendJson(ws, { type: 'ack', id: msg.id, ok: true }))
                    .catch(err => sendJson(ws, { type: 'ack', id: msg.id, ok: false, error: String((err && err.message) || err) }));
            }
        });
        ws.on('close', () => {
            state.clients = wss.clients.size;
            broadcast({ type: 'clients', count: state.clients });
            if (typeof options.onClientsChange === 'function') { try { options.onClientsChange(state.clients); } catch (e) { /* ignore */ } }
        });
        ws.on('error', () => { /* ignore */ });
    });

    const heartbeat = setInterval(() => {
        wss.clients.forEach(ws => {
            if (ws.isAlive === false) { try { ws.terminate(); } catch (e) { /* ignore */ } return; }
            ws.isAlive = false;
            try { ws.ping(); } catch (e) { /* ignore */ }
        });
    }, 30000);
    if (heartbeat.unref) heartbeat.unref();

    const port = await listenOn(server, host, options.port || DEFAULT_PORT, 10);
    state.port = port;

    // mDNS advertisement (best effort)
    if (Bonjour && options.mdns !== false) {
        try {
            bonjour = new Bonjour();
            service = bonjour.publish({ name: 'Just Scan Bridge (' + os.hostname() + ')', type: SERVICE_TYPE, protocol: 'tcp', port, txt: { app: 'just-scan', version: VERSION, token: token ? '1' : '0' } });
            service.on('error', (err) => logger('mDNS error:', err && err.message));
        } catch (e) { logger('mDNS advertise unavailable:', e.message); }
    }

    await initSerial();
    await initKeyboard();

    function localAddresses() {
        const out = [];
        const ifs = os.networkInterfaces();
        Object.keys(ifs).forEach(name => (ifs[name] || []).forEach(n => { if (n && n.family === 'IPv4' && !n.internal) out.push(n.address); }));
        return out;
    }
    function info() {
        return {
            running: true, port: port, version: VERSION, clients: state.clients,
            inputCount: state.inputCount, lastInputAt: state.lastInputAt,
            serialReady: state.serialReady, keyboardReady: state.keyboardReady,
            tokenRequired: !!token, addresses: localAddresses(), urls: localAddresses().map(a => 'ws://' + a + ':' + port),
            uptime: Math.round((Date.now() - startedAt) / 1000)
        };
    }
    function close() {
        clearInterval(heartbeat);
        try { if (serialPort && serialPort.isOpen) serialPort.close(); } catch (e) { /* ignore */ }
        try { if (wss) wss.close(); } catch (e) { /* ignore */ }
        try { if (bonjour) bonjour.destroy(); } catch (e) { /* ignore */ }
        try { server.close(); } catch (e) { /* ignore */ }
    }

    return { port, host, info, close, state };
}

/** Discover bridges on the local network via mDNS (_justscan._tcp). */
function discoverBridges(timeoutMs) {
    timeoutMs = Number(timeoutMs) || 2500;
    return new Promise((resolve) => {
        if (!Bonjour) return resolve([]);
        const bonjour = new Bonjour();
        const found = new Map();
        let browser = null;
        let done = false;
        const finish = () => {
            if (done) return; done = true;
            try { if (browser) browser.stop(); } catch (e) { /* ignore */ }
            try { bonjour.destroy(); } catch (e) { /* ignore */ }
            resolve(Array.from(found.values()));
        };
        try {
            browser = bonjour.find({ type: SERVICE_TYPE, protocol: 'tcp' });
            browser.on('up', (s) => {
                if (!s) return;
                const addrs = [];
                (Array.isArray(s.addresses) ? s.addresses : []).forEach(a => { if (a && addrs.indexOf(a) < 0) addrs.push(a); });
                if (!addrs.length && s.referer && s.referer.address) addrs.push(s.referer.address);
                const ipv4 = addrs.filter(a => /^\d+\.\d+\.\d+\.\d+$/.test(a));
                const use = ipv4.length ? ipv4 : addrs;
                const port = s.port;
                found.set(s.fqdn || s.name || (use[0] + ':' + port), {
                    name: s.name || 'Just Scan Bridge', host: s.host || '', port: port, addresses: use,
                    urls: use.map(a => 'ws://' + a + ':' + port), txt: s.txt || {}
                });
            });
        } catch (e) { return finish(); }
        setTimeout(finish, timeoutMs);
    });
}

module.exports = { createBridgeServer, discoverBridges, parseInput, toSerialString, VERSION, DEFAULT_PORT };

if (require.main === module) {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        console.log('Usage: node bridge/server.js [--port 8765] [--host 0.0.0.0] [--serial COM3] [--baud 9600] [--keyboard] [--token secret]');
        process.exit(0);
    }
    createBridgeServer({
        port: args.port || DEFAULT_PORT, host: args.host || '0.0.0.0', serialPath: args.serialPath || '',
        baudRate: args.baudRate || 9600, keyboard: !!args.keyboard, token: args.token || '',
        logger: function () { console.log.apply(console, ['[bridge]'].concat(Array.prototype.slice.call(arguments))); }
    }).then(bridge => {
        const inf = bridge.info();
        console.log('[bridge] Just Scan Bridge v' + VERSION + ' listening on ws://' + inf.addresses.join(': ' + bridge.port + ' / ') + ':' + bridge.port);
        console.log('[bridge] clients connect to: ' + (inf.urls.join(' , ') || 'ws://localhost:' + bridge.port));
        const shutdown = () => { bridge.close(); process.exit(0); };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
    }).catch(err => { console.error('[bridge] failed to start:', err.message); process.exit(1); });
}
