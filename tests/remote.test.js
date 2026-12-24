'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');

const remote = require('../bridge/remote.js');
const mobileRemote = require('../js/remote.js');
const { createAgent } = require('../bridge/agent.js');

function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

function makeClock() {
    let t = 100000;
    let nextId = 1;
    const timers = new Map();
    return {
        now: () => t,
        setTimer(fn, ms) {
            const id = nextId++;
            timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn });
            return id;
        },
        clearTimer(id) { timers.delete(id); },
        advance(ms) {
            const target = t + Math.max(0, Number(ms) || 0);
            let guard = 0;
            while (guard++ < 5000) {
                let next = null;
                for (const [id, timer] of timers) {
                    if (timer.at <= target && (!next || timer.at < next.timer.at)) next = { id, timer };
                }
                if (!next) break;
                timers.delete(next.id);
                t = next.timer.at;
                next.timer.fn();
            }
            t = target;
        }
    };
}

// ---------------- Desktop bridge: mouse protocol + controller ----------------

test('remote bridge URLs and mouse line protocol', () => {
    assert.equal(remote.remoteRootUrl('https://fb.test/', '0100'), 'https://fb.test/desktop/0100/remote.json');
    assert.equal(remote.remoteRequestUrl('https://fb.test', '0100'), 'https://fb.test/desktop/0100/remote/request.json');
    assert.equal(remote.remoteInputUrl('https://fb.test', '0100'), 'https://fb.test/desktop/0100/remote/input.json');
    assert.equal(remote.screenUrl('https://fb.test', '0100'), 'https://fb.test/desktop/0100/screen.json');
    assert.equal(remote.remoteStatusUrl('https://fb.test', '0100'), 'https://fb.test/desktop/0100/remoteStatus.json');
    assert.equal(mobileRemote.screenUrl('https://fb.test/', '0100'), 'https://fb.test/desktop/0100/screen.json');

    assert.deepEqual(remote.encodeMouseAction('move', 0.5, 0.25), ['M 32768 16384']);
    assert.deepEqual(remote.encodeMouseAction('move', 2, -1), ['M 65535 0']);
    assert.deepEqual(remote.encodeMouseAction('left', 0, 1), ['C 0 65535 l']);
    assert.deepEqual(remote.encodeMouseAction('double', 0.25, 0.75), ['C 16384 49151 d']);
    assert.deepEqual(remote.encodeMouseAction('right', 0.1, 0.2), ['C 6554 13107 r']);
    assert.deepEqual(remote.encodeMouseAction('unknown', 0.5, 0.5), []);
    assert.deepEqual(remote.encodeMouseAction('left', NaN, 0.5), []);
    assert.deepEqual(remote.encodeWheelAction(120), ['W 120']);
    assert.deepEqual(remote.encodeWheelAction(-240), ['W -240']);
    assert.deepEqual(remote.encodeWheelAction(99999), ['W 2400']);
    assert.deepEqual(remote.encodeWheelAction(0), []);
    assert.deepEqual(remote.encodeWheelAction('x'), []);
    const helperSrc = fs.readFileSync(path.join(__dirname, '..', 'bridge', 'mouse-helper.ps1'), 'utf8');
    assert.ok(helperSrc.includes('SendInput') && helperSrc.includes('ABSOLUTE') && helperSrc.includes('READY'));
    assert.ok(helperSrc.includes('WHEEL') && helperSrc.includes('Wheel(') && helperSrc.includes("$parts[0] -eq 'W'"), 'mouse helper supports wheel scrolling');
});

test('remote event stream reducer applies root puts and patches', () => {
    const state = { request: null, input: null };
    let r = remote.applyRemoteEvent({ event: 'put', data: JSON.stringify({ path: '/', data: { request: { on: true, w: 500 }, input: { seq: 1, t: 'move', u: 0.5, v: 0.5 } } }) }, state);
    assert.equal(r.initial, true);
    assert.deepEqual(r.keys.sort(), ['input', 'request']);
    assert.equal(state.request.w, 500);
    assert.equal(state.input.seq, 1);

    r = remote.applyRemoteEvent({ event: 'patch', data: JSON.stringify({ path: '/request', data: { on: false } }) }, state);
    assert.deepEqual(r.keys, ['request']);
    assert.equal(state.request.on, false);
    assert.equal(state.request.w, 500, 'patch merges with existing request fields');

    r = remote.applyRemoteEvent({ event: 'put', data: JSON.stringify({ path: '/input', data: { seq: 2, t: 'left', u: 0.2, v: 0.3 } }) }, state);
    assert.deepEqual(r.keys, ['input']);
    assert.equal(state.input.t, 'left');

    r = remote.applyRemoteEvent({ event: 'patch', data: JSON.stringify({ path: '/input/u', data: 0.9 }) }, state);
    assert.deepEqual(r.keys, ['input']);
    assert.equal(state.input.u, 0.9);
    assert.equal(state.input.t, 'left');

    r = remote.applyRemoteEvent({ event: 'put', data: JSON.stringify({ path: '/', data: null }) }, state);
    assert.equal(r.initial, true);
    assert.equal(state.request, null);
    assert.equal(state.input, null);
    assert.deepEqual(remote.applyRemoteEvent({ event: 'patch', data: 'not-json' }, state).keys, []);
});

test('remote controller streams screen frames on demand and executes mouse actions once', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url: String(url), method: (init && init.method) || 'GET', body: init && init.body ? JSON.parse(init.body) : undefined });
        return { ok: true, status: 200 };
    };
    const mouse = [];
    const sink = {
        warmUp() { mouse.push('warm'); },
        move(u, v) { mouse.push(['move', u, v]); return true; },
        click(u, v, kind) { mouse.push(['click', kind, u, v]); return true; },
        wheel(delta) { mouse.push(['wheel', delta]); return true; },
        close() { mouse.push('close'); }
    };
    let captureArgs = null;
    let captures = 0;
    let clock = 5000;
    const controller = remote.createRemoteController({
        rootUrl: 'https://fb.test', phone: '0100', fetchImpl, mouseSink: sink,
        capture: async (opts) => {
            captures++;
            captureArgs = opts;
            return { dataUrl: 'data:image/jpeg;base64,AAAA', width: 1088, height: 870, screenWidth: 1280, screenHeight: 1024, cursor: { u: 0.4, v: 0.6 } };
        },
        now: () => clock, version: '5.0.0', requestTimeoutMs: 1000, frameTimeoutMs: 200
    });
    try {
        controller.start();
        assert.equal(controller.isActive(), false);
        assert.deepEqual(mouse, ['warm'], 'mouse helper is warmed once at start so the first touch is instant');
        controller.handleInput({ sid: 'a', seq: 1, t: 'move', u: 0.5, v: 0.5 });
        assert.deepEqual(mouse, ['warm'], 'input is ignored before the viewer is active');

        controller.handleRequest({ on: true, w: 800, fps: 5, q: 70 });
        assert.equal(controller.isActive(), true);
        assert.deepEqual(controller.getState().settings, { width: 800, fps: 5, quality: 70 });
        assert.equal(mouse[0], 'warm');
        await wait(40);
        assert.ok(captures >= 1, 'frames are captured while active');
        assert.equal(captureArgs.width, 800);
        assert.equal(captureArgs.quality, 70);
        const screenPuts = calls.filter(c => c.url === 'https://fb.test/desktop/0100/screen.json' && c.method === 'PUT');
        assert.ok(screenPuts.length >= 1);
        assert.equal(screenPuts[0].body.jpg, 'data:image/jpeg;base64,AAAA');
        assert.equal(screenPuts[0].body.sw, 1280);
        assert.equal(screenPuts[0].body.sh, 1024);
        assert.deepEqual(screenPuts[0].body.cursor, { u: 0.4, v: 0.6 });

        assert.equal(controller.handleInput({ sid: 'a', seq: 1, t: 'move', u: 0.5, v: 0.5 }), true);
        assert.equal(controller.handleInput({ sid: 'a', seq: 1, t: 'move', u: 0.1, v: 0.1 }), false, 'duplicate sequence is ignored');
        assert.equal(controller.handleInput({ sid: 'a', seq: 2, t: 'move', u: 0.25, v: 0.75 }), true);
        assert.equal(controller.handleInput({ sid: 'a', seq: 3, t: 'left', u: 0.2, v: 0.3 }), true);
        assert.equal(controller.handleInput({ sid: 'a', seq: 4, t: 'double', u: 0.4, v: 0.5 }), true);
        assert.equal(controller.handleInput({ sid: 'a', seq: 5, t: 'right', u: 0.6, v: 0.7 }), true);
        assert.equal(controller.handleInput({ sid: 'a', seq: 6, t: 'wheel', u: 0.6, v: 0.7 }), false, 'wheel without a delta is ignored');
        assert.equal(controller.handleInput({ sid: 'a', seq: 7, t: 'wheel', u: 0.6, v: 0.7, d: 0 }), false);
        assert.equal(controller.handleInput({ sid: 'a', seq: 8, t: 'wheel', u: 0.6, v: 0.7, d: -0.5 }), true);
        assert.equal(controller.getState().lastMouse.t, 'wheel');
        assert.equal(controller.getState().lastMouse.d, -60);
        assert.equal(controller.handleInput({ sid: 'b', seq: 1, t: 'left', u: 0.1, v: 0.2 }), true, 'new session resets sequence');
        assert.deepEqual(mouse.slice(1), [
            ['move', 0.5, 0.5],
            ['move', 0.25, 0.75],
            ['click', 'left', 0.2, 0.3],
            ['click', 'double', 0.4, 0.5],
            ['click', 'right', 0.6, 0.7],
            ['wheel', -60],
            ['click', 'left', 0.1, 0.2]
        ]);
        const lastMouse = controller.getState().lastMouse;
        assert.equal(lastMouse.t, 'left');
        assert.equal(lastMouse.sid, 'b');

        // Settings are clamped to safe bounds.
        controller.handleRequest({ on: true, w: 99999, fps: 99, q: 1 });
        assert.deepEqual(controller.getState().settings, { width: 1280, fps: 10, quality: 25 });

        // Turning the viewer off stops capture and clears the published frame.
        controller.handleRequest({ on: false });
        assert.equal(controller.isActive(), false);
        await wait(10);
        assert.ok(calls.some(c => c.url === 'https://fb.test/desktop/0100/screen.json' && c.method === 'DELETE'));
        const statusCalls = calls.filter(c => c.url === 'https://fb.test/desktop/0100/remoteStatus.json');
        assert.ok(statusCalls.some(c => c.body && c.body.active === true));
        assert.ok(statusCalls.some(c => c.body && c.body.active === false && c.body.reason === 'off'));

        // Heartbeat timeout stops a stale viewer automatically.
        controller.handleRequest({ on: true });
        assert.equal(controller.isActive(), true);
        clock += 5000;
        controller.checkTimeout();
        assert.equal(controller.isActive(), false);
        await wait(10);
        assert.ok(calls.some(c => c.url === 'https://fb.test/desktop/0100/remoteStatus.json' && c.body && c.body.reason === 'timeout'));

        // applyState drives the same paths from watcher state.
        controller.applyState({ request: { on: true }, input: { sid: 'z', seq: 1, t: 'move', u: 0.5, v: 0.5 } }, { initial: true });
        assert.equal(controller.isActive(), true);
        controller.applyState({ request: { on: true }, input: { sid: 'z', seq: 2, t: 'left', u: 0.5, v: 0.5 } }, { changed: ['input'] });
        assert.equal(controller.getState().lastMouse.seq, 2);
    } finally {
        await controller.stop();
    }
    assert.ok(mouse.includes('close'));
});

test('remote watcher consumes the Firebase SSE subtree for request/input', async () => {
    let feedRes = null;
    const srv = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: put\ndata: ' + JSON.stringify({ path: '/', data: null }) + '\n\n');
        feedRes = res;
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const updates = [];
    let connected = false;
    const watcher = remote.createRemoteWatcher({
        rootUrl: 'http://127.0.0.1:' + port, phone: '0100', logger: () => {},
        reconnectMin: 50, reconnectMax: 100,
        onConnection: (ok) => { connected = ok; },
        onUpdate: (state, keys, meta) => updates.push({ request: state.request && { ...state.request }, input: state.input && { ...state.input }, keys: keys.slice(), initial: meta.initial })
    });
    try {
        watcher.start();
        for (let i = 0; i < 300 && !(feedRes && connected); i++) await wait(10);
        assert.ok(connected && feedRes, 'watcher should connect');
        feedRes.write('event: patch\ndata: ' + JSON.stringify({ path: '/request', data: { on: true, w: 420, fps: 3 } }) + '\n\n');
        for (let i = 0; i < 200 && updates.length < 2; i++) await wait(10);
        assert.ok(updates.some(u => u.initial));
        assert.ok(updates.some(u => u.request && u.request.on === true && u.keys.includes('request')));
        feedRes.write('event: patch\ndata: ' + JSON.stringify({ path: '/input', data: { sid: 's1', seq: 1, t: 'left', u: 0.4, v: 0.6 } }) + '\n\n');
        for (let i = 0; i < 200 && !updates.some(u => u.input); i++) await wait(10);
        assert.ok(updates.some(u => u.input && u.input.t === 'left' && u.input.seq === 1));
        assert.equal(watcher.getState().request.w, 420);
    } finally {
        watcher.stop();
        try { if (feedRes) feedRes.end(); } catch (e) { /* ignore */ }
        await new Promise(r => srv.close(r));
    }
});

test('mouse sink copies the helper, writes protocol lines and restarts after exit', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'js-mouse-'));
    const procs = [];
    const spawnImpl = (cmd, args, opts) => {
        const proc = new EventEmitter();
        proc.cmd = cmd; proc.args = args; proc.opts = opts;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.stdin = { written: [], destroyed: false, on() {}, write(s) { this.written.push(s); return true; }, end() { this.destroyed = true; } };
        proc.killed = false;
        proc.kill = () => { proc.killed = true; };
        procs.push(proc);
        return proc;
    };
    const logs = [];
    const sink = remote.createMouseSink({
        platform: 'win32', spawnImpl, logger: (m) => logs.push(m),
        userDataDir: dir, helperSourcePath: path.join(__dirname, '..', 'bridge', 'mouse-helper.ps1'), powershell: 'powershell.exe'
    });
    try {
        assert.equal(sink.supported, true);
        assert.equal(sink.move(0.5, 0.5), true);
        assert.equal(procs.length, 1);
        const proc = procs[0];
        assert.equal(proc.cmd, 'powershell.exe');
        assert.ok(proc.args.includes('-WindowStyle') && proc.args.includes('Hidden'));
        assert.equal(proc.opts.windowsHide, true);
        const helperCopy = path.join(dir, 'mouse-helper.ps1');
        assert.ok(fs.existsSync(helperCopy), 'helper script is copied to userData for asar builds');
        assert.ok(proc.args.includes(helperCopy));
        assert.deepEqual(proc.stdin.written[0], 'M 32768 32768\n');
        proc.stdout.emit('data', 'READY\n');
        assert.equal(sink.isReady(), true);
        sink.click(0.25, 0.75, 'double');
        assert.equal(proc.stdin.written[1], 'C 16384 49151 d\n');
        sink.click(0.1, 0.2, 'right');
        assert.equal(proc.stdin.written[2], 'C 6554 13107 r\n');
        proc.emit('exit', 0, null);
        assert.equal(sink.hasChild(), false);
    } finally {
        sink.close();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
});

test('mouse-helper.ps1 compiles and reports READY (Windows only)', { skip: process.platform !== 'win32' }, async () => {
    const helper = path.join(__dirname, '..', 'bridge', 'mouse-helper.ps1');
    await new Promise((resolve, reject) => {
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', helper], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '', err = '';
        const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* ignore */ } reject(new Error('helper timeout: ' + err + out)); }, 20000);
        child.stdout.on('data', (d) => {
            out += String(d);
            if (out.includes('READY')) {
                clearTimeout(timer);
                try { child.stdin.end(); } catch (e) { /* ignore */ }
                try { child.kill(); } catch (e) { /* ignore */ }
                resolve();
            }
        });
        child.stderr.on('data', (d) => { err += String(d); });
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('exit', () => { if (!out.includes('READY')) { clearTimeout(timer); reject(new Error('helper exited before READY: ' + err + out)); } });
    });
});

test('agent advertises remote desktop support only when screen capture is provided', () => {
    const base = { fetchImpl: async () => ({ ok: false, status: 0 }), sink: { warmUp() {}, send() {}, close() {} }, logger: () => {}, settings: { channels: { internet: false, lan: false, bluetooth: false, auto: false } } };
    const withoutCapture = createAgent(base);
    assert.equal(withoutCapture.getState().remote.enabled, false);
    const withCapture = createAgent(Object.assign({}, base, { captureScreen: async () => null }));
    assert.equal(withCapture.getState().remote.enabled, true);
    assert.equal(withCapture.getState().remote.connected, false);
    assert.equal(withCapture.getState().remote.active, false);
});

// ---------------- Mobile client ----------------

class FakeES {
    static instances = [];
    constructor(url) {
        this.url = url;
        this.listeners = {};
        this.closed = false;
        FakeES.instances.push(this);
    }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    close() { this.closed = true; }
    emit(type, data) { (this.listeners[type] || []).forEach(fn => fn({ data })); }
}

test('mobile remote client requests frames, streams SSE frames and sends mouse input', async () => {
    FakeES.instances = [];
    const requests = [];
    const fetchImpl = async (url, init) => {
        requests.push({ url: String(url), method: (init && init.method) || 'GET', body: init && init.body ? JSON.parse(init.body) : undefined, keepalive: !!(init && init.keepalive) });
        return { ok: true, status: 200, json: async () => null };
    };
    const frames = [];
    const statuses = [];
    let clears = 0;
    let clock = 1000;
    const client = mobileRemote.createClient({
        rootUrl: 'https://fb.test', getPhone: () => '0100', fetchImpl, EventSourceImpl: FakeES,
        now: () => clock, onFrame: (f) => frames.push(f), onStatus: (s) => statuses.push(s), onClear: () => { clears++; },
        heartbeatMs: 30, staleMs: 35, width: 420, fps: 3, quality: 48
    });
    try {
        assert.equal(client.startViewing(), true);
        assert.equal(client.isViewing(), true);
        assert.equal(FakeES.instances.length, 1);
        assert.equal(FakeES.instances[0].url, 'https://fb.test/desktop/0100/screen.json?t=1000');
        let req = requests.find(r => r.url === 'https://fb.test/desktop/0100/remote/request.json');
        assert.ok(req && req.method === 'PATCH');
        assert.equal(req.body.on, true);
        assert.equal(req.body.w, 420);
        assert.equal(req.body.fps, 3);
        assert.equal(req.body.q, 48);
        assert.ok(req.keepalive);

        const es = FakeES.instances[0];
        const frame = { v: 1, ts: 1001, w: 420, h: 315, sw: 1280, sh: 960, cursor: { u: 0.25, v: 0.75 }, jpg: 'data:image/jpeg;base64,BBBB' };
        es.emit('put', JSON.stringify({ path: '/', data: frame }));
        assert.equal(frames.length, 1);
        assert.equal(frames[0].jpg, frame.jpg);
        assert.equal(frames[0].sw, 1280);
        assert.deepEqual(frames[0].cursor, { u: 0.25, v: 0.75 });
        assert.equal(statuses[statuses.length - 1].state, 'live');

        // An older upload that arrives after a newer frame is ignored; newer frames pass.
        es.emit('put', JSON.stringify({ path: '/', data: Object.assign({}, frame, { ts: 999, jpg: 'data:image/jpeg;base64,OLD' }) }));
        assert.equal(frames.length, 1, 'stale out-of-order frame is dropped');
        es.emit('put', JSON.stringify({ path: '/', data: Object.assign({}, frame, { ts: 1200, jpg: 'data:image/jpeg;base64,NEW', cursor: { u: 0.5, v: 0.5 } }) }));
        assert.equal(frames.length, 2);
        assert.equal(frames[1].jpg, 'data:image/jpeg;base64,NEW');
        assert.equal(frames[1].cursor.u, 0.5);

        // malformed / empty payloads are ignored gracefully
        es.emit('put', JSON.stringify({ path: '/', data: { jpg: 'not-an-image' } }));
        es.emit('put', 'garbage');
        assert.equal(frames.length, 2);

        assert.equal(client.sendMove(0.25, 0.75), true);
        assert.equal(client.sendClick(0.1, 0.2, 'double'), true);
        assert.equal(client.sendClick(0.3, 0.4, 'right'), true);
        assert.equal(client.sendClick(0.5, 0.6, 'left'), true);
        assert.equal(client.sendClick(0.5, 0.6, 'bogus'), true);
        assert.equal(client.sendMove('x', 0.5), false);
        await wait(0); // let the serialized input queue drain (one PATCH in flight at a time)
        const inputs = requests.filter(r => r.url === 'https://fb.test/desktop/0100/remote/input.json');
        assert.equal(inputs.length, 5);
        assert.deepEqual(inputs.map(r => r.body.seq), [1, 2, 3, 4, 5]);
        assert.deepEqual(inputs.map(r => r.body.t), ['move', 'double', 'right', 'left', 'left']);
        assert.equal(inputs[0].body.u, 0.25);
        assert.equal(inputs[0].body.v, 0.75);
        assert.ok(inputs.every(r => r.method === 'PATCH' && r.keepalive && typeof r.body.sid === 'string' && r.body.sid.length > 2));
        assert.equal(inputs[0].body.sid, inputs[4].body.sid);

        // clamping of out-of-range coordinates
        client.sendMove(2, -3);
        const last = requests.filter(r => r.url.endsWith('/input.json')).pop();
        assert.equal(last.body.u, 1);
        assert.equal(last.body.v, 0);
        assert.equal(last.body.seq, 6);

        // scrollbar wheel: delta in notches, zero is rejected
        assert.equal(client.sendWheel(0.5, 0.5, 0), false);
        assert.equal(client.sendWheel(0.5, 0.5, 2.4), true);
        await wait(0);
        const wheelReq = requests.filter(r => r.url.endsWith('/input.json')).pop();
        assert.equal(wheelReq.body.t, 'wheel');
        assert.equal(wheelReq.body.d, 2);
        assert.equal(wheelReq.body.u, 0.5);
        assert.equal(wheelReq.body.ts, 1000);

        // heartbeat keeps the PC streaming while viewing; the fake clock advances so staleness can elapse
        clock += 60;
        const before = requests.filter(r => r.url.endsWith('/request.json') && r.body.on === true).length;
        await wait(75);
        const after = requests.filter(r => r.url.endsWith('/request.json') && r.body.on === true).length;
        assert.ok(after > before, 'viewer heartbeat repeats');
        assert.equal(frames.length, 2);

        // stale stream clears the image and reports stale state
        await wait(90);
        assert.ok(clears >= 1);
        assert.equal(client.getStatus().state, 'stale');

        // an event with null data clears and goes back to waiting
        es.emit('put', JSON.stringify({ path: '/', data: null }));
        assert.equal(client.getStatus().state, 'waiting');

        assert.equal(client.stopViewing(), true);
        assert.equal(es.closed, true);
        assert.equal(client.isViewing(), false);
        const off = requests.filter(r => r.url.endsWith('/request.json')).pop();
        assert.equal(off.body.on, false);
        assert.equal(client.getStatus().state, 'idle');

        // cannot start viewing without a phone
        const noPhone = mobileRemote.createClient({ rootUrl: 'https://fb.test', getPhone: () => null, fetchImpl, EventSourceImpl: FakeES });
        assert.equal(noPhone.startViewing(), false);
    } finally {
        client.destroy();
        await wait(10);
    }
});

test('mobile remote input keeps one PATCH in flight, coalesces drag moves and never drops clicks', async () => {
    FakeES.instances = [];
    const requests = [];
    const pending = [];
    const fetchImpl = (url, init) => {
        const rec = { url: String(url), method: (init && init.method) || 'GET', body: init && init.body ? JSON.parse(init.body) : undefined, keepalive: !!(init && init.keepalive) };
        requests.push(rec);
        if (rec.url.indexOf('/remote/input.json') >= 0) return new Promise((resolve) => pending.push(resolve));
        return Promise.resolve({ ok: true, status: 200, json: async () => null });
    };
    const client = mobileRemote.createClient({ rootUrl: 'https://fb.test', getPhone: () => '0100', fetchImpl, EventSourceImpl: FakeES, now: () => 2000 });
    const inputReqs = () => requests.filter(r => r.url.endsWith('/input.json'));
    try {
        assert.equal(client.startViewing(), true);
        assert.equal(client.sendMove(0.1, 0.1), true);
        assert.equal(inputReqs().length, 1, 'the first move is sent immediately');
        // While the first move is in flight, queue several drag moves plus a tap.
        client.sendMove(0.2, 0.2);
        client.sendMove(0.3, 0.3);
        client.sendMove(0.4, 0.4);
        client.sendClick(0.6, 0.7, 'left');
        assert.equal(inputReqs().length, 1, 'no PATCH flood while one move is in flight');
        pending.shift()({ ok: true, status: 200 });
        await wait(0);
        assert.equal(inputReqs().length, 2);
        assert.equal(inputReqs()[1].body.t, 'left', 'queued moves before a tap are redundant and dropped');
        assert.equal(inputReqs()[1].body.u, 0.6);
        assert.equal(inputReqs()[1].body.v, 0.7);
        assert.equal(inputReqs()[1].body.seq, inputReqs()[0].body.seq + 1);

        // Drag moves while a click is in flight, then another click: both clicks are kept in order.
        client.sendMove(0.05, 0.05);
        client.sendMove(0.06, 0.06);
        client.sendClick(0.8, 0.9, 'right');
        pending.shift()({ ok: true, status: 200 });
        await wait(0);
        const afterClicks = inputReqs().slice(2);
        assert.deepEqual(afterClicks.map(r => r.body.t), ['right']);
        assert.equal(afterClicks[0].body.u, 0.8);
        assert.equal(afterClicks[0].body.v, 0.9);

        // Pure drag (no click): pending moves coalesce down to the newest position.
        pending.shift()({ ok: true, status: 200 });
        await wait(0);
        client.sendMove(0.11, 0.11);
        client.sendMove(0.12, 0.12);
        client.sendMove(0.13, 0.13);
        client.sendMove(0.14, 0.14);
        assert.equal(inputReqs().length, 4);
        pending.shift()({ ok: true, status: 200 });
        await wait(0);
        const tail = inputReqs().slice(-2);
        assert.equal(tail[1].body.t, 'move');
        assert.equal(tail[1].body.u, 0.14);
        assert.equal(tail[1].body.v, 0.14);
        assert.deepEqual(inputReqs().map(r => r.body.seq), inputReqs().map((r, i) => i + 1), 'seq is strictly increasing');

        // After the viewer leaves, input is no longer accepted.
        client.stopViewing();
        assert.equal(client.sendMove(0.5, 0.5), false);
        pending.shift()({ ok: true, status: 200 });
        await wait(0);
        assert.equal(inputReqs().length, 5, 'no input PATCH is sent after stopViewing');
    } finally {
        client.destroy();
        await wait(10);
    }
});

test('mobile remote wheel input queues notches for the scrollbar and merges consecutive wheel updates', async () => {
    FakeES.instances = [];
    const requests = [];
    let release = null;
    const fetchImpl = (url, init) => {
        const rec = { url: String(url), method: (init && init.method) || 'GET', body: init && init.body ? JSON.parse(init.body) : undefined };
        requests.push(rec);
        if (rec.url.indexOf('/remote/input.json') >= 0) return new Promise((r) => { release = r; });
        return Promise.resolve({ ok: true, status: 200, json: async () => null });
    };
    const client = mobileRemote.createClient({ rootUrl: 'https://fb.test', getPhone: () => '0100', fetchImpl, EventSourceImpl: FakeES, now: () => 3000 });
    const inputs = () => requests.filter(r => r.url.endsWith('/input.json'));
    try {
        assert.equal(client.startViewing(), true);
        assert.equal(client.sendWheel(0.5, 0.5, 0), false);
        assert.equal(client.sendWheel(0.5, 0.5, 1), true);
        assert.equal(inputs().length, 1);
        assert.equal(inputs()[0].body.t, 'wheel');
        assert.equal(inputs()[0].body.d, 1);
        client.sendWheel(0.5, 0.5, 2);
        client.sendWheel(0.5, 0.5, 3); // merged into one 5-notch wheel update
        client.sendMove(0.4, 0.4);
        client.sendWheel(0.4, 0.4, 2); // behind the move: kept separate
        assert.equal(inputs().length, 1, 'wheel updates wait for the in-flight PATCH');
        release({ ok: true, status: 200 });
        await wait(0);
        assert.equal(inputs().length, 2);
        assert.equal(inputs()[1].body.t, 'wheel');
        assert.equal(inputs()[1].body.d, 5);
        release({ ok: true, status: 200 });
        await wait(0);
        assert.equal(inputs().length, 3);
        assert.equal(inputs()[2].body.t, 'move');
        release({ ok: true, status: 200 });
        await wait(0);
        assert.equal(inputs().length, 4);
        assert.equal(inputs()[3].body.t, 'wheel');
        assert.equal(inputs()[3].body.d, 2);
        assert.deepEqual(inputs().map(r => r.body.seq), [1, 2, 3, 4]);
    } finally {
        client.destroy();
        await wait(10);
    }
});

// ---------------- Mobile view math + gestures ----------------

test('remote view math clamps zoom/pan and maps touches to screen coordinates', () => {
    const w = 200, h = 100;
    assert.deepEqual(mobileRemote.clampView({ zoom: 0.5, panX: 50, panY: 50 }, w, h), { zoom: 1, panX: 0, panY: 0 });
    assert.deepEqual(mobileRemote.clampView({ zoom: 2, panX: 10, panY: 10 }, w, h), { zoom: 2, panX: 0, panY: 0 });
    assert.deepEqual(mobileRemote.clampView({ zoom: 2, panX: -500, panY: -500 }, w, h), { zoom: 2, panX: -200, panY: -100 });
    assert.equal(mobileRemote.clampView({ zoom: 99, panX: 0, panY: 0 }, w, h).zoom, mobileRemote.MAX_ZOOM);

    const z = mobileRemote.zoomViewAt({ zoom: 1, panX: 0, panY: 0 }, 2, 100, 50, w, h);
    assert.deepEqual(z, { zoom: 2, panX: -100, panY: -50 });
    const b = { left: 10, top: 20, width: w, height: h };
    assert.deepEqual(mobileRemote.mapPointToScreen(110, 70, b, z), { u: 0.5, v: 0.5, inside: true });
    assert.deepEqual(mobileRemote.mapPointToScreen(10, 20, b, z), { u: 0.25, v: 0.25, inside: true });
    assert.deepEqual(mobileRemote.mapPointToScreen(210, 120, b, z), { u: 0.75, v: 0.75, inside: true });
    assert.equal(mobileRemote.mapPointToScreen(5, 20, b, z).inside, false);
    const base = { zoom: 1, panX: 0, panY: 0 };
    assert.deepEqual(mobileRemote.mapPointToScreen(5, 20, b, base), { u: 0, v: 0, inside: false });
    assert.deepEqual(mobileRemote.mapPointToScreen(250, 200, b, base), { u: 1, v: 1, inside: false });
});

function makeGestureHarness() {
    const clock = makeClock();
    const bounds = { left: 10, top: 20, width: 200, height: 100 };
    const moves = [];
    const cursor = { u: 0.5, v: 0.5 };
    let view = { zoom: 1, panX: 0, panY: 0 };
    const g = mobileRemote.createGestureMachine({
        now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
        getBounds: () => bounds,
        getView: () => view,
        setView: (v) => { view = mobileRemote.clampView(v, bounds.width, bounds.height); },
        getCursor: () => ({ u: cursor.u, v: cursor.v }),
        mapPoint: (x, y) => mobileRemote.mapPointToScreen(x, y, bounds, view),
        onMove: (u, v) => { cursor.u = u; cursor.v = v; moves.push({ u, v }); }
    });
    return {
        clock, bounds, moves, cursor, g, getView: () => view,
        setView: (v) => { view = mobileRemote.clampView(v, bounds.width, bounds.height); }
    };
}

test('touch gestures: tap, double tap and two-finger tap never click or move the cursor', () => {
    const h = makeGestureHarness();
    h.g.pointerDown(1, 110, 70);
    h.clock.advance(50);
    h.g.pointerUp(1, 110, 70);
    h.clock.advance(600);
    assert.deepEqual(h.moves, [], 'touching without dragging does not jump the cursor to the finger');
    assert.equal(h.cursor.u, 0.5);

    // Double tap: two quick taps do nothing (clicks come from the on-screen buttons now).
    h.g.pointerDown(2, 60, 45);
    h.clock.advance(30);
    h.g.pointerUp(2, 60, 45);
    h.clock.advance(100);
    h.g.pointerDown(3, 60, 45);
    h.clock.advance(30);
    h.g.pointerUp(3, 60, 45);
    h.clock.advance(600);
    assert.deepEqual(h.moves, []);

    // Two-finger tap: no right click either.
    h.g.pointerDown(4, 60, 50);
    h.clock.advance(20);
    h.g.pointerDown(5, 140, 70);
    h.clock.advance(30);
    h.g.pointerUp(4, 60, 50);
    h.clock.advance(20);
    h.g.pointerUp(5, 140, 70);
    h.clock.advance(600);
    assert.deepEqual(h.moves, []);
    assert.deepEqual(h.getView(), { zoom: 1, panX: 0, panY: 0 });
    h.g.destroy();

    // A tiny jitter below the drag threshold is treated as a tap: no cursor movement.
    const j = makeGestureHarness();
    j.g.pointerDown(1, 50, 50);
    j.g.pointerMove(1, 51, 50);
    j.g.pointerUp(1, 51, 50);
    assert.deepEqual(j.moves, []);
    assert.equal(j.cursor.u, 0.5);
    j.g.destroy();
});

test('touch gestures: one-finger drag moves the cursor like a touchpad by the finger delta', () => {
    let h = makeGestureHarness();
    // Cursor starts at the centre; drag on a 200x100 view: cursor moves by dx/200, dy/100.
    h.g.pointerDown(1, 30, 30);
    assert.deepEqual(h.moves, [], 'touching the screen does not jump the cursor to the finger');
    h.clock.advance(10);
    h.g.pointerMove(1, 60, 40); // +30px, +10px => +0.15, +0.10
    assert.equal(h.moves.length, 1);
    assert.equal(h.moves[0].u, 0.65);
    assert.equal(h.moves[0].v, 0.6);
    h.clock.advance(5);
    h.g.pointerMove(1, 90, 50); // +60px, +20px => +0.30, +0.20 from the starting cursor
    assert.equal(h.moves.length, 1, 'moves within 20ms are throttled');
    h.clock.advance(20);
    assert.equal(h.moves.length, 2);
    assert.equal(h.cursor.u, 0.8);
    assert.equal(h.cursor.v, 0.7);
    h.g.pointerUp(1, 90, 50);
    h.clock.advance(500);
    assert.equal(h.moves.length, 2, 'releasing at the already-sent position sends nothing extra');
    assert.equal(h.cursor.u, 0.8);

    // The cursor stays where it is on the next touch: a new drag moves it relative to there.
    h.g.pointerDown(2, 150, 80);
    h.clock.advance(10);
    h.g.pointerMove(2, 110, 80); // -40px => -0.2 (queued; released before the throttle timer)
    h.g.pointerUp(2, 110, 80);
    assert.ok(Math.abs(h.cursor.u - 0.6) < 1e-9, 'cursor=' + h.cursor.u);
    assert.ok(Math.abs(h.cursor.v - 0.7) < 1e-9);
    assert.ok(Math.abs(h.moves[h.moves.length - 1].u - 0.6) < 1e-9, 'the final drag position is flushed on release');

    // Drags clamp at the screen edges.
    h.g.pointerDown(3, 150, 50);
    h.clock.advance(30);
    h.g.pointerMove(3, 600, 50);
    h.g.pointerUp(3, 600, 50);
    assert.equal(h.cursor.u, 1);
    h.g.destroy();
});

test('touch gestures: dragging while zoomed moves the cursor proportionally to the zoomed view', () => {
    const h = makeGestureHarness();
    h.setView({ zoom: 2, panX: -150, panY: -50 });
    h.g.pointerDown(1, 100, 60);
    h.clock.advance(10);
    h.g.pointerMove(1, 140, 60); // +40px at zoom 2 on width 200 => +0.1 of the screen
    h.g.pointerUp(1, 140, 60);
    assert.ok(Math.abs(h.cursor.u - 0.6) < 1e-9, 'cursor=' + h.cursor.u);
    assert.ok(Math.abs(h.cursor.v - 0.5) < 1e-9);
    h.g.destroy();
});

test('touch gestures: pinch zooms on the mouse pointer so it stays in the middle; two-finger drag pans', () => {
    // Pinch out with the cursor at (0.7, 0.3): zoom triples and the cursor lands in the view centre.
    let h = makeGestureHarness();
    h.cursor.u = 0.7; h.cursor.v = 0.3;
    h.g.pointerDown(1, 110, 70);
    h.g.pointerDown(2, 160, 70);
    h.clock.advance(20);
    h.g.pointerMove(1, 60, 70);   // dist 50 -> 150
    h.g.pointerMove(2, 210, 70);
    const zoomed = h.getView();
    assert.equal(zoomed.zoom, 3);
    assert.ok(Math.abs(zoomed.panX - 200 * (0.5 - 0.7 * 3)) < 0.01, 'panX=' + zoomed.panX);
    assert.ok(Math.abs(zoomed.panY - 100 * (0.5 - 0.3 * 3)) < 0.01, 'panY=' + zoomed.panY);
    const cx = zoomed.panX + h.cursor.u * h.bounds.width * zoomed.zoom;
    const cy = zoomed.panY + h.cursor.v * h.bounds.height * zoomed.zoom;
    assert.ok(Math.abs(cx - h.bounds.width / 2) < 0.01 && Math.abs(cy - h.bounds.height / 2) < 0.01, 'cursor is centred after zoom');
    h.g.pointerUp(1, 60, 70);
    h.clock.advance(20);
    h.g.pointerUp(2, 210, 70);
    h.clock.advance(500);
    assert.deepEqual(h.moves, [], 'pinch never moves the mouse');

    // Pinch in below 1x clamps to the unzoomed view.
    h.g.pointerDown(3, 40, 50);
    h.g.pointerDown(4, 160, 50);
    h.clock.advance(20);
    h.g.pointerMove(3, 90, 50);
    h.g.pointerMove(4, 110, 50); // dist 120 -> 20
    assert.deepEqual(h.getView(), { zoom: 1, panX: 0, panY: 0 });
    h.g.pointerUp(3, 90, 50);
    h.g.pointerUp(4, 110, 50);
    h.g.destroy();

    // zoomOnCursor math clamps at the screen edges and at MAX_ZOOM.
    assert.deepEqual(mobileRemote.zoomOnCursor(2, { u: 1, v: 0 }, 200, 100), { zoom: 2, panX: -200, panY: 0 });
    assert.deepEqual(mobileRemote.zoomOnCursor(0.5, { u: 0.5, v: 0.5 }, 200, 100), { zoom: 1, panX: 0, panY: 0 });
    assert.deepEqual(mobileRemote.zoomOnCursor(2, { u: 0.5, v: 0.5 }, 200, 100), { zoom: 2, panX: -100, panY: -50 });
    assert.deepEqual(mobileRemote.zoomOnCursor(99, { u: 0.5, v: 0.5 }, 200, 100), { zoom: 4, panX: -300, panY: -150 });

    // When zoomed, two fingers moving together (fixed distance) pan the zoomed view.
    h = makeGestureHarness();
    h.setView({ zoom: 3, panX: -100, panY: -50 });
    h.g.pointerDown(1, 80, 60);
    h.g.pointerDown(2, 140, 60);
    h.clock.advance(20);
    h.g.pointerMove(1, 60, 40);
    h.g.pointerMove(2, 120, 40);
    const panned = h.getView();
    assert.equal(panned.zoom, 3, 'distance unchanged keeps zoom');
    assert.ok(Math.abs(panned.panX - (-120)) < 0.01, 'panX=' + panned.panX);
    assert.ok(Math.abs(panned.panY - (-70)) < 0.01, 'panY=' + panned.panY);
    h.g.pointerUp(1, 60, 40);
    h.g.pointerUp(2, 120, 40);
    h.clock.advance(500);
    assert.deepEqual(h.moves, [], 'two-finger pan never moves the mouse');
    h.g.destroy();
});

test('SSE parsing handles multi-event chunks and split chunks', () => {
    const a = mobileRemote.parseSseChunk('event: put\ndata: {"path":"/","data":null}\n\nevent: patch\ndata: {"path":"/request","data":{"on":true}}\n\nevent: patch\ndata: {"path":"/input"');
    assert.equal(a.events.length, 2);
    assert.equal(a.events[0].event, 'put');
    assert.equal(a.events[1].data, '{"path":"/request","data":{"on":true}}');
    assert.ok(a.rest.startsWith('event: patch'));
    const b = mobileRemote.parseSseChunk(a.rest + ',"data":{"seq":1}}\n\n');
    assert.equal(b.events.length, 1);
    assert.equal(JSON.parse(b.events[0].data).path, '/input');
    const c = mobileRemote.parseSseChunk('data: line1\ndata: line2\n\n');
    assert.equal(c.events[0].data, 'line1\nline2');
    const d = mobileRemote.parseSseChunk('\n\n');
    assert.equal(d.events.length, 0);
});
