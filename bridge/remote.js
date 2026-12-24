'use strict';

/*
 * Remote desktop bridge for the Just Scan desktop agent.
 *
 * Firebase layout (all under the account phone, separate from keyboard commands):
 *   /desktop/<phone>/remote/request.json   phone -> PC: { on, ts, w, fps, q } viewer heartbeat
 *   /desktop/<phone>/remote/input.json     phone -> PC: { sid, seq, t, u, v, ts } mouse action
 *   /desktop/<phone>/remote.json           SSE subtree watched by the PC (request + input)
 *   /desktop/<phone>/screen.json           PC -> phone: latest JPEG frame { v, ts, w, h, sw, sh, jpg }
 *   /desktop/<phone>/remoteStatus.json     PC -> phone/debug: { active, ts, ... }
 *
 * Mouse actions are executed on Windows through a persistent PowerShell helper
 * (bridge/mouse-helper.ps1) using user32 SendInput, so no native Node module is required.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const fb = require('./firebase');

const DEFAULT_WIDTH = 1088;
const DEFAULT_FPS = 8;
const DEFAULT_QUALITY = 68;
const MIN_WIDTH = 240;
const MAX_WIDTH = 1280;
const MIN_FPS = 1;
const MAX_FPS = 10;
const MIN_QUALITY = 25;
const MAX_QUALITY = 85;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const MAX_PUBLISH_INFLIGHT = 3;

function enc(segment) { return encodeURIComponent(String(segment)); }

function remoteRootUrl(rootUrl, phone) { return fb.cleanRoot(rootUrl) + '/' + fb.DESKTOP_PATH + '/' + enc(phone) + '/remote.json'; }
function remoteRequestUrl(rootUrl, phone) { return fb.cleanRoot(rootUrl) + '/' + fb.DESKTOP_PATH + '/' + enc(phone) + '/remote/request.json'; }
function remoteInputUrl(rootUrl, phone) { return fb.cleanRoot(rootUrl) + '/' + fb.DESKTOP_PATH + '/' + enc(phone) + '/remote/input.json'; }
function screenUrl(rootUrl, phone) { return fb.cleanRoot(rootUrl) + '/' + fb.DESKTOP_PATH + '/' + enc(phone) + '/screen.json'; }
function remoteStatusUrl(rootUrl, phone) { return fb.cleanRoot(rootUrl) + '/' + fb.DESKTOP_PATH + '/' + enc(phone) + '/remoteStatus.json'; }

// ---------------- Firebase REST write helpers ----------------

function withTimeout(fetchImpl, url, init, timeoutMs) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl && timeoutMs ? setTimeout(() => { try { ctrl.abort(); } catch (e) { /* ignore */ } }, timeoutMs) : null;
    if (timer && timer.unref) timer.unref();
    const opts = Object.assign({}, init || {}, ctrl ? { signal: ctrl.signal } : {});
    return Promise.resolve().then(() => fetchImpl(url, opts)).finally(() => { if (timer) clearTimeout(timer); });
}

async function writeJson(fetchImpl, url, method, body, timeoutMs) {
    if (!fetchImpl) return false;
    try {
        const init = { method: method || 'PUT', cache: 'no-store' };
        if (body !== undefined) {
            init.headers = { 'Content-Type': 'application/json' };
            init.body = JSON.stringify(body);
        }
        const res = await withTimeout(fetchImpl, url, init, timeoutMs || 6000);
        const ok = !!(res && res.ok !== false && (!res.status || res.status < 400));
        // Drain the small response body so the HTTP keep-alive connection can be reused.
        if (ok && res && typeof res.text === 'function') {
            try { await res.text(); } catch (e) { /* ignore body read errors */ }
        }
        return ok;
    } catch (e) {
        return false;
    }
}

// ---------------- Firebase stream event handling for /remote.json ----------------

function isPlainObject(v) { return !!(v && typeof v === 'object' && !Array.isArray(v)); }

function mergePlain(target, patch, removeNulls) {
    const out = {};
    if (isPlainObject(target)) Object.keys(target).forEach(k => { out[k] = target[k]; });
    if (!isPlainObject(patch)) return out;
    Object.keys(patch).forEach(k => {
        const v = patch[k];
        if (v == null) { if (removeNulls) delete out[k]; else out[k] = null; }
        else if (isPlainObject(v)) out[k] = mergePlain(out[k], v, removeNulls);
        else out[k] = v;
    });
    return out;
}

function sameJson(a, b) { return JSON.stringify(a == null ? null : a) === JSON.stringify(b == null ? null : b); }

/**
 * Apply one Firebase REST stream event (put/patch) to remote state { request, input }.
 * Returns { keys: ['request'|'input'], initial: boolean }.
 */
function applyRemoteEvent(ev, state) {
    const result = { keys: [], initial: false };
    if (!ev || !ev.data || ev.data === 'null') return result;
    let payload;
    try { payload = JSON.parse(ev.data); } catch (e) { return result; }
    if (!payload || typeof payload !== 'object') return result;
    const rawPath = typeof payload.path === 'string' ? payload.path : '/';
    const data = payload.data;
    const isRoot = rawPath === '/' || rawPath === '';
    const isPut = ev.event === 'put';
    result.initial = !!(isPut && isRoot);

    if (isRoot) {
        if (data == null || typeof data !== 'object') {
            if (state.request != null) { state.request = null; result.keys.push('request'); }
            if (state.input != null) { state.input = null; result.keys.push('input'); }
            return result;
        }
        if (isPut) {
            const nextRequest = isPlainObject(data.request) ? data.request : null;
            const nextInput = isPlainObject(data.input) ? data.input : null;
            if (!sameJson(nextRequest, state.request)) { state.request = nextRequest; result.keys.push('request'); }
            if (!sameJson(nextInput, state.input)) { state.input = nextInput; result.keys.push('input'); }
        } else {
            ['request', 'input'].forEach(k => {
                if (Object.prototype.hasOwnProperty.call(data, k)) {
                    const next = isPlainObject(data[k]) ? data[k] : null;
                    if (!sameJson(next, state[k])) { state[k] = next; result.keys.push(k); }
                }
            });
        }
        return result;
    }

    const segs = rawPath.replace(/^\/+/, '').split('/').filter(Boolean);
    const top = segs[0];
    if (top !== 'request' && top !== 'input') return result;
    if (segs.length === 1) {
        state[top] = isPlainObject(data) ? (isPut ? data : mergePlain(state[top], data, true)) : null;
    } else {
        // Nested field event (e.g. /input/seq) — merge into the object at the top-level key.
        const cur = isPlainObject(state[top]) ? Object.assign({}, state[top]) : {};
        let node = cur;
        for (let i = 1; i < segs.length - 1; i++) {
            const k = segs[i];
            node[k] = isPlainObject(node[k]) ? Object.assign({}, node[k]) : {};
            node = node[k];
        }
        const last = segs[segs.length - 1];
        if (data == null) delete node[last]; else node[last] = data;
        state[top] = cur;
    }
    result.keys.push(top);
    return result;
}

/**
 * Long-lived SSE watcher for /desktop/<phone>/remote.json.
 * options: { rootUrl, phone, onConnection(ok, detail), onUpdate(state, changedKeys, meta), logger, reconnectMin, reconnectMax }
 */
function createRemoteWatcher(options) {
    options = options || {};
    const rootUrl = fb.cleanRoot(options.rootUrl);
    const phone = options.phone;
    const logger = typeof options.logger === 'function' ? options.logger : function () {};
    const reconnectMin = Number(options.reconnectMin) || 1500;
    const reconnectMax = Number(options.reconnectMax) || 20000;
    const onConnection = typeof options.onConnection === 'function' ? options.onConnection : function () {};
    const onUpdate = typeof options.onUpdate === 'function' ? options.onUpdate : function () {};
    const state = { request: null, input: null };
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
        const url = new URL(remoteRootUrl(rootUrl, phone));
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
                res.setEncoding('utf8');
                res.on('data', () => {});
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
                if (buffer.length > 512 * 1024) buffer = buffer.slice(-65536);
                let parsed;
                try { parsed = fb.parseSseChunk(buffer); } catch (e) { parsed = { events: [], rest: '' }; }
                buffer = parsed.rest;
                parsed.events.forEach(ev => {
                    if (!ev || ev.event === 'keep-alive' || ev.event === 'cancel' || ev.event === 'auth_revoked') return;
                    let result = { keys: [], initial: false };
                    try { result = applyRemoteEvent(ev, state); } catch (e) { result = { keys: [], initial: false }; }
                    if (result.keys.length || result.initial) {
                        try { onUpdate(state, result.keys, { initial: result.initial, event: ev.event }); }
                        catch (e) { logger('remote watcher handler error:', e && e.message); }
                    }
                });
            });
            res.on('end', () => finish(false, 'stream ended'));
            res.on('close', () => finish(false, 'stream closed'));
            res.on('error', (err) => finish(false, String((err && err.message) || err)));
        });
        req = request;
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
        isConnected() { return connected; },
        getState() { return { request: state.request ? Object.assign({}, state.request) : null, input: state.input ? Object.assign({}, state.input) : null }; }
    };
}

// ---------------- Mouse helper (persistent PowerShell SendInput sink) ----------------

function clamp01(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return null;
    return Math.max(0, Math.min(1, v));
}

/** Encode a mouse action into helper line-protocol commands. */
function encodeMouseAction(kind, u, v) {
    const uu = clamp01(u), vv = clamp01(v);
    if (uu === null || vv === null) return [];
    const x = Math.round(uu * 65535);
    const y = Math.round(vv * 65535);
    const k = String(kind || '').toLowerCase();
    if (k === 'move') return ['M ' + x + ' ' + y];
    const code = k === 'right' ? 'r' : (k === 'double' ? 'd' : (k === 'left' ? 'l' : ''));
    if (!code) return [];
    return ['C ' + x + ' ' + y + ' ' + code];
}

/** Encode a mouse-wheel delta (raw Windows wheel units, 120 = one notch) into a helper line. */
function encodeWheelAction(delta) {
    const n = Math.round(Number(delta));
    if (!Number.isFinite(n) || n === 0) return [];
    const clamped = Math.max(-2400, Math.min(2400, n));
    return ['W ' + clamped];
}

function createMouseSink(options) {
    options = options || {};
    const platform = options.platform || process.platform;
    const logger = typeof options.logger === 'function' ? options.logger : function () {};
    const spawnImpl = options.spawnImpl || spawn;
    const userDataDir = options.userDataDir || null;
    const sourcePath = options.helperSourcePath || path.join(__dirname, 'mouse-helper.ps1');
    const powershell = options.powershell || 'powershell.exe';
    let child = null;
    let ready = false;
    let closed = false;
    let restartTimer = null;
    let helperFile = null;

    function helperPath() {
        if (helperFile) return helperFile;
        if (platform !== 'win32') return sourcePath;
        if (!userDataDir) { helperFile = sourcePath; return helperFile; }
        try {
            fs.mkdirSync(userDataDir, { recursive: true });
            const dest = path.join(userDataDir, 'mouse-helper.ps1');
            const src = fs.readFileSync(sourcePath, 'utf8');
            let old = '';
            try { old = fs.readFileSync(dest, 'utf8'); } catch (e) { old = ''; }
            if (old !== src) fs.writeFileSync(dest, '\ufeff' + src, 'utf8');
            helperFile = dest;
        } catch (e) {
            logger('mouse helper copy failed:', e && e.message);
            helperFile = sourcePath;
        }
        return helperFile;
    }
    function start() {
        if (platform !== 'win32' || closed) return null;
        if (child && !child.killed) return child;
        let proc;
        try {
            proc = spawnImpl(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', helperPath()], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        } catch (e) {
            logger('mouse helper spawn failed:', e && e.message);
            return null;
        }
        child = proc; ready = false;
        let out = '';
        if (proc.stdout) proc.stdout.on('data', (d) => {
            out += String(d);
            if (out.length > 2000) out = out.slice(-2000);
            if (!ready && out.indexOf('READY') >= 0) ready = true;
            out.split(/\r?\n/).forEach(line => { if (line && line.indexOf('ERR ') === 0) logger('mouse helper:', line); });
        });
        if (proc.stderr) proc.stderr.on('data', (d) => { const t = String(d).trim(); if (t) logger('mouse helper stderr:', t.slice(0, 300)); });
        if (proc.stdin) proc.stdin.on('error', () => { /* helper died; handled on exit */ });
        proc.on('error', (err) => { logger('mouse helper error:', err && err.message); });
        proc.on('exit', () => {
            if (child === proc) { child = null; ready = false; }
            if (!closed && platform === 'win32' && restartTimer === null) {
                restartTimer = setTimeout(() => { restartTimer = null; if (!closed && !child) start(); }, 3000);
                if (restartTimer.unref) restartTimer.unref();
            }
        });
        return proc;
    }
    function warmUp() { start(); }
    function writeLines(lines) {
        if (!lines.length) return false;
        for (let attempt = 0; attempt < 2; attempt++) {
            const proc = child && !child.killed ? child : start();
            if (!proc || !proc.stdin || proc.stdin.destroyed) { child = null; continue; }
            try {
                proc.stdin.write(lines.join('\n') + '\n');
                return true;
            } catch (e) {
                logger('mouse write failed:', e && e.message);
                try { proc.kill(); } catch (err) { /* ignore */ }
                child = null;
            }
        }
        return false;
    }
    function sendAction(kind, u, v) { return writeLines(encodeMouseAction(kind, u, v)); }
    function sendWheelUnits(delta) { return writeLines(encodeWheelAction(delta)); }
    function close() {
        closed = true;
        if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
        const proc = child; child = null; ready = false;
        if (proc) {
            try { if (proc.stdin) proc.stdin.end(); } catch (e) { /* ignore */ }
            try { proc.kill(); } catch (e) { /* ignore */ }
        }
    }
    return {
        supported: platform === 'win32',
        warmUp, close, isReady() { return ready; }, hasChild() { return !!child; },
        move(u, v) { return sendAction('move', u, v); },
        click(u, v, kind) { return sendAction(kind || 'left', u, v); },
        wheel(delta) { return sendWheelUnits(delta); }
    };
}

// ---------------- Remote controller (screen streaming + mouse input) ----------------

function clampNum(v, lo, hi, def) {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.max(lo, Math.min(hi, n));
}

function createRemoteController(options) {
    options = options || {};
    const rootUrl = fb.cleanRoot(options.rootUrl);
    const phone = String(options.phone || '');
    const fetchImpl = options.fetchImpl || null;
    const capture = typeof options.capture === 'function' ? options.capture : null;
    const logger = typeof options.logger === 'function' ? options.logger : function () {};
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const version = String(options.version || '');
    const requestTimeoutMs = Number(options.requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS;
    const frameTimeoutMs = Number(options.frameTimeoutMs) || 8000;
    const keepMovedSink = options.mouseSink === false;

    let settings = {
        width: Math.round(clampNum(options.width, MIN_WIDTH, MAX_WIDTH, DEFAULT_WIDTH)),
        fps: clampNum(options.fps, MIN_FPS, MAX_FPS, DEFAULT_FPS),
        quality: Math.round(clampNum(options.quality, MIN_QUALITY, MAX_QUALITY, DEFAULT_QUALITY))
    };
    let started = false;
    let active = false;
    let epoch = 0;
    let frameTimer = null;
    let activeTimer = null;
    let frameBusy = false;
    let lastRequestAt = 0;
    let lastError = '';
    let lastErrorAt = 0;
    let lastFrameWriteErrorAt = 0;
    let lastFrame = null;
    let lastMouse = null;
    let lastSid = '';
    let lastSeq = -Infinity;
    let publishQueue = null;
    let publishInFlight = 0;
    let lastStopReason = 'stop';
    let sink = keepMovedSink ? null : (options.mouseSink || null);
    let sinkWarmed = false;
    const maxPublishInflight = Math.max(1, Math.round(Number(options.maxInflight) || MAX_PUBLISH_INFLIGHT));

    function ensureMouseSink() {
        if (keepMovedSink) return null;
        if (sink) return sink;
        if (options.mouseSink) { sink = options.mouseSink; return sink; }
        sink = createMouseSink({ platform: options.platform || process.platform, userDataDir: options.userDataDir, logger, spawnImpl: options.spawnImpl, powershell: options.powershell });
        return sink;
    }
    function warmMouseSink() {
        if (sinkWarmed) return;
        const ms = ensureMouseSink();
        if (!ms) return;
        sinkWarmed = true;
        if (typeof ms.warmUp === 'function') { try { ms.warmUp(); } catch (e) { /* ignore */ } }
    }

    function publishStatus(isActive, reason) {
        if (!fetchImpl) return Promise.resolve(false);
        return writeJson(fetchImpl, remoteStatusUrl(rootUrl, phone), 'PUT', {
            active: !!isActive, ts: now(), version, reason: reason || '',
            w: settings.width, fps: settings.fps, q: settings.quality,
            lastFrame: lastFrame ? { at: lastFrame.at, w: lastFrame.w, h: lastFrame.h, bytes: lastFrame.bytes } : null,
            error: lastError || ''
        }, 4000);
    }
    function clearScreen() {
        if (!fetchImpl) return Promise.resolve(false);
        return writeJson(fetchImpl, screenUrl(rootUrl, phone), 'DELETE', undefined, 4000);
    }
    function scheduleFrame(ep, delay) {
        if (!active || ep !== epoch) return;
        if (frameTimer) clearTimeout(frameTimer);
        frameTimer = setTimeout(() => { frameTimer = null; runFrame(ep); }, Math.max(0, delay));
        if (frameTimer.unref) frameTimer.unref();
    }
    // Uploads are pipelined (a few in flight at once) and intermediate frames are dropped when the
    // link is slower than capture, so the phone always gets the newest frame as fast as possible.
    function pumpPublish(ep) {
        if (!fetchImpl) { publishQueue = null; return; }
        while (active && ep === epoch && publishInFlight < maxPublishInflight && publishQueue) {
            const payload = publishQueue;
            publishQueue = null;
            publishInFlight++;
            writeJson(fetchImpl, screenUrl(rootUrl, phone), 'PUT', payload, frameTimeoutMs).then((ok) => {
                if (!ok) {
                    if (!lastFrameWriteErrorAt || now() - lastFrameWriteErrorAt > 5000) {
                        lastFrameWriteErrorAt = now();
                        logger('remote screen publish failed');
                    }
                    return;
                }
                if (active && ep === epoch) {
                    if (!lastFrame || payload.ts >= lastFrame.ts) {
                        lastFrame = { at: now(), ts: payload.ts, w: payload.w, h: payload.h, bytes: payload.jpg.length };
                    }
                    lastError = '';
                } else if (!active) {
                    // A frame finished uploading after the viewer stopped: make sure it is cleared again.
                    clearScreen();
                }
            }).catch(() => {}).finally(() => {
                publishInFlight = Math.max(0, publishInFlight - 1);
                if (active && ep === epoch) pumpPublish(ep);
            });
        }
    }
    async function runFrame(ep) {
        if (!active || ep !== epoch || !capture) return;
        if (frameBusy) { scheduleFrame(ep, 30); return; }
        frameBusy = true;
        const t0 = now();
        try {
            const shot = await Promise.resolve().then(() => capture({ width: settings.width, quality: settings.quality, fps: settings.fps }));
            if (active && ep === epoch && shot && shot.dataUrl) {
                const payload = {
                    v: 1, ts: now(),
                    w: Number(shot.width) || settings.width,
                    h: Number(shot.height) || 0,
                    sw: Number(shot.screenWidth) || 0,
                    sh: Number(shot.screenHeight) || 0,
                    jpg: String(shot.dataUrl)
                };
                const cur = shot.cursor;
                if (cur && typeof cur === 'object') {
                    const cu = clamp01(cur.u), cv = clamp01(cur.v);
                    if (cu !== null && cv !== null) {
                        payload.cursor = { u: Math.round(cu * 10000) / 10000, v: Math.round(cv * 10000) / 10000 };
                    }
                }
                publishQueue = payload;
                pumpPublish(ep);
            }
        } catch (e) {
            if (!lastErrorAt || now() - lastErrorAt > 5000) {
                lastErrorAt = now();
                logger('remote capture error:', e && e.message);
            }
            lastError = String((e && e.message) || e);
        } finally {
            frameBusy = false;
            if (active && ep === epoch) {
                const interval = 1000 / settings.fps;
                scheduleFrame(ep, Math.max(10, interval - (now() - t0)));
            }
        }
    }
    function startCapture() {
        if (active || !capture) return false;
        active = true;
        const ep = ++epoch;
        lastError = '';
        publishQueue = null;
        lastStopReason = '';
        warmMouseSink();
        publishStatus(true, 'start');
        scheduleFrame(ep, 0);
        return true;
    }
    function stopCapture(reason) {
        const wasActive = active;
        active = false;
        epoch++;
        if (frameTimer) { clearTimeout(frameTimer); frameTimer = null; }
        publishQueue = null;
        lastRequestAt = 0;
        lastStopReason = reason || 'stop';
        if (!wasActive && publishInFlight === 0) {
            if (lastStopReason) publishStatus(false, lastStopReason);
            return Promise.resolve(false);
        }
        publishStatus(false, lastStopReason);
        return clearScreen();
    }
    function checkTimeout() {
        if (active && lastRequestAt && now() - lastRequestAt > requestTimeoutMs) {
            logger('remote viewer heartbeat timed out');
            stopCapture('timeout');
        }
    }
    function handleRequest(req) {
        if (!req || typeof req !== 'object' || !req.on) {
            if (active) stopCapture('off');
            return false;
        }
        lastRequestAt = now();
        settings = {
            width: Math.round(clampNum(req.w, MIN_WIDTH, MAX_WIDTH, DEFAULT_WIDTH)),
            fps: clampNum(req.fps, MIN_FPS, MAX_FPS, DEFAULT_FPS),
            quality: Math.round(clampNum(req.q != null ? req.q : req.quality, MIN_QUALITY, MAX_QUALITY, DEFAULT_QUALITY))
        };
        if (!active) return startCapture();
        return true;
    }
    function handleInput(input) {
        if (!active || !input || typeof input !== 'object') return false;
        const t = String(input.t || '').toLowerCase();
        if (t !== 'move' && t !== 'left' && t !== 'double' && t !== 'right' && t !== 'wheel') return false;
        const u = clamp01(input.u), v = clamp01(input.v);
        if (u === null || v === null) return false;
        let wheelUnits = 0;
        if (t === 'wheel') {
            const notches = clampNum(input.d, -20, 20, 0);
            wheelUnits = Math.round(notches * 120);
            if (!wheelUnits) return false;
        }
        const sid = String(input.sid == null ? '' : input.sid);
        const seq = Number(input.seq);
        if (!Number.isFinite(seq)) return false;
        if (sid !== lastSid) { lastSid = sid; lastSeq = -Infinity; }
        if (seq <= lastSeq) return false;
        lastSeq = seq;
        const ms = ensureMouseSink();
        if (!ms) return false;
        try {
            if (t === 'move') { if (typeof ms.move === 'function') ms.move(u, v); }
            else if (t === 'wheel') {
                if (typeof ms.wheel === 'function') ms.wheel(wheelUnits);
                else return false;
            }
            else if (typeof ms.click === 'function') ms.click(u, v, t);
            lastMouse = { t, u, v, at: now(), sid, seq };
            if (t === 'wheel') lastMouse.d = wheelUnits;
            return true;
        } catch (e) {
            logger('remote mouse error:', e && e.message);
            return false;
        }
    }
    function applyState(state, meta) {
        meta = meta || {};
        const snap = state || {};
        const initial = !!meta.initial;
        const changed = Array.isArray(meta.changed) ? meta.changed : null;
        if (initial || !changed || changed.indexOf('request') >= 0) {
            handleRequest(snap.request);
        }
        if (!initial && (!changed || changed.indexOf('input') >= 0)) {
            handleInput(snap.input);
        }
        return true;
    }
    function start() {
        if (started) return;
        started = true;
        activeTimer = setInterval(checkTimeout, 1500);
        if (activeTimer.unref) activeTimer.unref();
        // Compile the PowerShell mouse helper now so the very first remote touch responds instantly.
        warmMouseSink();
    }
    function stop() {
        started = false;
        if (activeTimer) { clearInterval(activeTimer); activeTimer = null; }
        const p = stopCapture('shutdown');
        if (sink && typeof sink.close === 'function') { try { sink.close(); } catch (e) { /* ignore */ } }
        if (!options.mouseSink) sink = null;
        return p;
    }
    function isActive() { return active; }
    function getState() {
        return {
            active, started, settings: Object.assign({}, settings),
            lastFrame: lastFrame ? Object.assign({}, lastFrame) : null,
            lastMouse: lastMouse ? Object.assign({}, lastMouse) : null,
            lastError: lastError || ''
        };
    }

    return { start, stop, handleRequest, handleInput, applyState, checkTimeout, isActive, getState, _stopCapture: stopCapture };
}

module.exports = {
    DEFAULT_WIDTH, DEFAULT_FPS, DEFAULT_QUALITY,
    remoteRootUrl, remoteRequestUrl, remoteInputUrl, screenUrl, remoteStatusUrl,
    writeJson, applyRemoteEvent, createRemoteWatcher,
    encodeMouseAction, encodeWheelAction, createMouseSink, createRemoteController
};
