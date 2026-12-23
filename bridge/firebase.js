'use strict';

/*
 * Firebase Realtime Database (REST) helpers for the desktop background agent.
 *
 * Layout (kept separate from the mobile app's /users/<phone> profile record):
 *   /users/<phone>.json                              account record created by the mobile app
 *   /desktop/<phone>/commands/<key>.json             pending commands phone -> PC
 *   /desktop/<phone>/status.json                     PC presence + LAN endpoint (read by the phone)
 *
 * The command stream uses Firebase's REST streaming (Server-Sent Events) with automatic reconnect.
 */

const http = require('http');
const https = require('https');

const DEFAULT_ROOT = 'https://just-scan-19ce1-default-rtdb.firebaseio.com';
const USERS_PATH = 'users';
const DESKTOP_PATH = 'desktop';
const MAX_MESSAGE = 4096;

function cleanRoot(root) {
    return String(root || DEFAULT_ROOT).trim().replace(/\/+$/, '');
}

function enc(segment) { return encodeURIComponent(String(segment)); }

function userUrl(rootUrl, phone) { return cleanRoot(rootUrl) + '/' + USERS_PATH + '/' + enc(phone) + '.json'; }
function commandsUrl(rootUrl, phone) { return cleanRoot(rootUrl) + '/' + DESKTOP_PATH + '/' + enc(phone) + '/commands.json'; }
function commandUrl(rootUrl, phone, key) { return cleanRoot(rootUrl) + '/' + DESKTOP_PATH + '/' + enc(phone) + '/commands/' + enc(key) + '.json'; }
function statusUrl(rootUrl, phone) { return cleanRoot(rootUrl) + '/' + DESKTOP_PATH + '/' + enc(phone) + '/status.json'; }

// ---------------- REST helpers ----------------

function withTimeout(fetchImpl, url, init, timeoutMs) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl && timeoutMs ? setTimeout(() => { try { ctrl.abort(); } catch (e) { /* ignore */ } }, timeoutMs) : null;
    const opts = Object.assign({}, init || {}, ctrl ? { signal: ctrl.signal } : {});
    return Promise.resolve().then(() => fetchImpl(url, opts)).finally(() => { if (timer) clearTimeout(timer); });
}

/** Read the mobile-created account record. Never throws. */
async function getUser(opts) {
    const { rootUrl, fetchImpl, phone, timeoutMs = 10000 } = opts || {};
    if (!fetchImpl) return { ok: false, error: 'network', status: 0 };
    try {
        const res = await withTimeout(fetchImpl, userUrl(rootUrl, phone), { method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store' }, timeoutMs);
        if (!res || res.ok === false) return { ok: false, error: 'http', status: (res && res.status) || 0 };
        let user = null;
        try { user = await res.json(); } catch (e) { user = null; }
        return { ok: true, user: user || null };
    } catch (e) {
        return { ok: false, error: 'network', message: String((e && e.message) || e) };
    }
}

async function writeMethod(opts, url, method, body) {
    const { fetchImpl, timeoutMs = 8000 } = opts || {};
    if (!fetchImpl) return { ok: false, error: 'network' };
    try {
        const res = await withTimeout(fetchImpl, url, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body)
        }, timeoutMs);
        return { ok: !!(res && res.ok), status: (res && res.status) || 0 };
    } catch (e) {
        return { ok: false, error: 'network', message: String((e && e.message) || e) };
    }
}

function deleteCommand(opts) {
    const { rootUrl, phone, key } = opts;
    return writeMethod(opts, commandUrl(rootUrl, phone, key), 'DELETE');
}

function setPresence(opts) {
    const { rootUrl, phone, status } = opts;
    return writeMethod(opts, statusUrl(rootUrl, phone), 'PATCH', status);
}

/** Queue one command for the desktop agent (used by tests / tools; the phone writes the same shape). */
function pushCommand(opts) {
    const { rootUrl, phone, message, ts, id } = opts;
    return writeMethod(opts, commandsUrl(rootUrl, phone), 'POST', {
        message: String(message == null ? '' : message).slice(0, MAX_MESSAGE),
        ts: Number(ts) || Date.now(),
        id: String(id || (Date.now().toString(36) + Math.random().toString(36).slice(2, 8))),
        from: 'agent-test'
    });
}

async function getPresence(opts) {
    const { rootUrl, fetchImpl, phone, timeoutMs = 6000 } = opts || {};
    if (!fetchImpl) return null;
    try {
        const res = await withTimeout(fetchImpl, statusUrl(rootUrl, phone), { method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store' }, timeoutMs);
        if (!res || res.ok === false) return null;
        return await res.json();
    } catch (e) { return null; }
}

// ---------------- SSE parsing / Firebase stream events ----------------

/** Feed a text chunk; returns { events: [{event, data}], rest }. */
function parseSseChunk(buffer) {
    const text = String(buffer == null ? '' : buffer);
    const events = [];
    let rest = text;
    // A complete event ends with a blank line (\n\n or \r\n\r\n).
    const sepRe = /\r?\n\r?\n/;
    let m;
    while ((m = sepRe.exec(rest))) {
        const block = rest.slice(0, m.index);
        rest = rest.slice(m.index + m[0].length);
        let event = 'message';
        const dataLines = [];
        block.split(/\r?\n/).forEach(line => {
            if (!line || line.charAt(0) === ':') return;
            const idx = line.indexOf(':');
            const field = idx < 0 ? line : line.slice(0, idx);
            let value = idx < 0 ? '' : line.slice(idx + 1);
            if (value.charAt(0) === ' ') value = value.slice(1);
            if (field === 'event') event = value;
            else if (field === 'data') dataLines.push(value);
        });
        if (dataLines.length) events.push({ event, data: dataLines.join('\n') });
    }
    return { events, rest };
}

function isCommandObject(v) {
    return !!(v && typeof v === 'object' && typeof v.message === 'string');
}

/**
 * Apply one Firebase stream event to a snapshot map.
 * state = { commands: Map<key, {message, ts, id}> }
 * Returns [{ key, command }] where command is null when the entry was removed.
 */
function applyFirebaseEvent(ev, state) {
    if (!ev || !ev.data || ev.data === 'null') return [];
    let payload;
    try { payload = JSON.parse(ev.data); } catch (e) { return []; }
    if (!payload || typeof payload !== 'object') return [];
    const path = typeof payload.path === 'string' ? payload.path : '/';
    const data = payload.data;
    const changed = [];
    const setOne = (key, value) => {
        if (!key) return;
        if (value == null) {
            if (state.commands.has(key)) { state.commands.delete(key); changed.push({ key, command: null }); }
            return;
        }
        if (!isCommandObject(value)) return;
        state.commands.set(key, value);
        changed.push({ key, command: value });
    };
    if (path === '/' || path === '') {
        if (data == null) {
            Array.from(state.commands.keys()).forEach(k => { state.commands.delete(k); changed.push({ key: k, command: null }); });
            return changed;
        }
        if (typeof data !== 'object') return [];
        if (ev.event === 'put') {
            const keep = new Set(Object.keys(data));
            Array.from(state.commands.keys()).forEach(k => { if (!keep.has(k)) { state.commands.delete(k); changed.push({ key: k, command: null }); } });
        }
        Object.keys(data).forEach(k => setOne(k, data[k]));
        return changed;
    }
    const key = path.replace(/^\/+/, '').split('/')[0];
    if (!key) return [];
    if (path.replace(/^\/+/, '') === key) {
        setOne(key, data);
    } else if (data && typeof data === 'object') {
        // Nested patch under an existing command: merge fields into it and re-emit.
        const prev = state.commands.get(key) || {};
        const merged = Object.assign({}, prev);
        Object.keys(data).forEach(f => { if (data[f] == null) delete merged[f]; else merged[f] = data[f]; });
        if (isCommandObject(merged)) { state.commands.set(key, merged); changed.push({ key, command: merged }); }
    }
    return changed;
}

/**
 * Long-lived Firebase command stream (SSE) with reconnect/backoff.
 * options: { rootUrl, phone, onConnection(ok, detail), onCommands([{key, command}]), logger, reconnectMin, reconnectMax }
 */
function createCommandWatcher(options) {
    options = options || {};
    const rootUrl = cleanRoot(options.rootUrl);
    const phone = options.phone;
    const logger = typeof options.logger === 'function' ? options.logger : function () {};
    const reconnectMin = Number(options.reconnectMin) || 1500;
    const reconnectMax = Number(options.reconnectMax) || 20000;
    const onConnection = typeof options.onConnection === 'function' ? options.onConnection : function () {};
    const onCommands = typeof options.onCommands === 'function' ? options.onCommands : function () {};
    const sseState = { commands: new Map() };
    let stopped = true;
    let req = null;
    let reconnectTimer = null;
    let attempt = 0;
    let connected = false;
    let generation = 0;

    function setConnected(ok, detail) {
        if (connected === ok && !detail) return;
        connected = ok;
        try { onConnection(ok, detail || ''); } catch (e) { /* ignore */ }
    }

    function scheduleReconnect() {
        if (stopped || reconnectTimer) return;
        attempt++;
        const delay = Math.min(reconnectMax, reconnectMin * Math.pow(2, Math.min(attempt - 1, 5)));
        reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, delay);
        if (reconnectTimer.unref) reconnectTimer.unref();
    }

    function connect() {
        if (stopped) return;
        const myGen = ++generation;
        const url = new URL(commandsUrl(rootUrl, phone));
        const mod = url.protocol === 'http:' ? http : https;
        let finished = false;
        const finish = (ok, detail) => {
            if (finished || myGen !== generation) return;
            finished = true;
            if (connected) setConnected(false, detail || '');
            if (req) { try { req.destroy(); } catch (e) { /* ignore */ } req = null; }
            scheduleReconnect();
        };
        const request = mod.request(url, {
            method: 'GET',
            headers: { Accept: 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }
        }, (res) => {
            if (myGen !== generation || stopped) { try { res.destroy(); } catch (e) { /* ignore */ } return; }
            if (res.statusCode !== 200) {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', c => { if (body.length < 300) body += c; });
                res.on('end', () => finish(false, 'HTTP ' + res.statusCode));
                res.on('error', () => finish(false, 'HTTP ' + res.statusCode));
                return;
            }
            attempt = 0;
            setConnected(true, '');
            res.setEncoding('utf8');
            let buffer = '';
            res.on('data', (chunk) => {
                if (myGen !== generation) return;
                buffer += chunk;
                if (buffer.length > 1024 * 1024) buffer = buffer.slice(-65536);
                let parsed;
                try { parsed = parseSseChunk(buffer); } catch (e) { parsed = { events: [], rest: '' }; }
                buffer = parsed.rest;
                parsed.events.forEach(ev => {
                    if (!ev || ev.event === 'keep-alive' || ev.event === 'cancel' || ev.event === 'auth_revoked') return;
                    let changes = [];
                    try { changes = applyFirebaseEvent(ev, sseState); } catch (e) { changes = []; }
                    const incoming = changes.filter(c => c.command);
                    if (incoming.length) {
                        try { onCommands(incoming); } catch (e) { logger('command handler error:', e && e.message); }
                    }
                });
            });
            res.on('end', () => finish(false, 'stream ended'));
            res.on('close', () => finish(false, 'stream closed'));
            res.on('error', (err) => finish(false, String((err && err.message) || err)));
        });
        req = request;
        // Firebase sends keep-alives every ~30s; use a longer inactivity timeout on the socket.
        request.setTimeout(70000, () => { finish(false, 'stream timeout'); });
        request.on('error', (err) => finish(false, String((err && err.message) || err)));
        request.end();
    }

    return {
        start() {
            if (!stopped) return;
            stopped = false; attempt = 0; connect();
        },
        stop() {
            stopped = true; generation++;
            if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
            if (req) { try { req.destroy(); } catch (e) { /* ignore */ } req = null; }
            if (connected) { connected = false; try { onConnection(false, 'stopped'); } catch (e) { /* ignore */ } }
        },
        reconnectNow() {
            if (stopped) return;
            generation++;
            if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
            if (req) { try { req.destroy(); } catch (e) { /* ignore */ } req = null; }
            if (connected) { connected = false; try { onConnection(false, 'reconnecting'); } catch (e) { /* ignore */ } }
            attempt = 0; connect();
        },
        isConnected() { return connected; }
    };
}

/**
 * Deduplicate, expire and execute incoming commands in order, deleting each one from Firebase
 * once handled (or immediately when it is stale/duplicate/invalid).
 * options: { maxAgeMs, now, execute(message, meta), remove(key), logger, seenLimit }
 */
function createCommandProcessor(options) {
    options = options || {};
    const maxAgeMs = options.maxAgeMs === undefined ? 120000 : Number(options.maxAgeMs);
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const execute = typeof options.execute === 'function' ? options.execute : async () => {};
    const remove = typeof options.remove === 'function' ? options.remove : async () => {};
    const logger = typeof options.logger === 'function' ? options.logger : function () {};
    const seen = new Set();
    const seenOrder = [];
    const seenLimit = Number(options.seenLimit) || 500;
    let chain = Promise.resolve();

    function markSeen(key) {
        if (seen.has(key)) return;
        seen.add(key); seenOrder.push(key);
        while (seenOrder.length > seenLimit) { const old = seenOrder.shift(); seen.delete(old); }
    }
    async function safeRemove(key) {
        try { await remove(key); } catch (e) { logger('command delete failed:', e && e.message); }
    }
    async function handleOne(item) {
        const key = item && item.key;
        const cmd = item && item.command;
        if (!key || !cmd) return;
        if (seen.has(key)) { await safeRemove(key); return; }
        markSeen(key);
        const message = String(cmd.message == null ? '' : cmd.message).slice(0, MAX_MESSAGE);
        const ts = Number(cmd.ts) || 0;
        const stale = !message || (maxAgeMs >= 0 && ts > 0 && (now() - ts) > maxAgeMs);
        if (stale) { await safeRemove(key); return; }
        try { await execute(message, { key, ts, id: cmd.id || '' }); }
        catch (e) { logger('command execute failed:', e && e.message); }
        await safeRemove(key);
    }
    return {
        handle(list) {
            const items = Array.isArray(list) ? list : [list];
            items.forEach(item => { chain = chain.then(() => handleOne(item)).catch(e => logger('command queue error:', e && e.message)); });
            return chain;
        },
        pending() { return chain; }
    };
}

module.exports = {
    DEFAULT_ROOT, USERS_PATH, DESKTOP_PATH, MAX_MESSAGE,
    cleanRoot, userUrl, commandsUrl, commandUrl, statusUrl,
    getUser, deleteCommand, setPresence, getPresence, pushCommand,
    parseSseChunk, applyFirebaseEvent, createCommandWatcher, createCommandProcessor
};
