'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');

const keyboard = require('../bridge/keyboard.js');
const fb = require('../bridge/firebase.js');
const { createAgent } = require('../bridge/agent.js');
const bridge = require('../bridge/server.js');

function b64(s) { return Buffer.from(s, 'utf8').toString('base64'); }
function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

// ---------------- Keyboard encoder / persistent sink ----------------

test('keyboard encoder maps legacy messages to text and key steps', () => {
    assert.deepEqual(keyboard.encodeKeyboardMessage('12345_ent'), ['T ' + b64('12345'), 'K 13']);
    assert.deepEqual(keyboard.encodeKeyboardMessage('enter'), ['K 13']);
    assert.deepEqual(keyboard.encodeKeyboardMessage('f8'), ['K 119']);
    assert.deepEqual(keyboard.encodeKeyboardMessage('win'), ['K 91']);
    assert.deepEqual(keyboard.encodeKeyboardMessage('ctrl+shift+esc'), ['K 17,16,27']);
    assert.deepEqual(keyboard.encodeKeyboardMessage('alt+tab'), ['K 18,9']);
    // "A+B" is a literal barcode (no modifier), not a key combination
    assert.deepEqual(keyboard.encodeKeyboardMessage('A+B'), ['T ' + b64('A+B')]);
    assert.deepEqual(keyboard.encodeKeyboardMessage('قهوة ١٢٣'), ['T ' + b64('قهوة ١٢٣')]);
    assert.deepEqual(keyboard.parseKeyboardSteps(''), []);
    assert.equal(keyboard.keyCodeForToken('F12'), 0x7B);
});

test('keyboard sink keeps one helper process alive and streams encoded lines to stdin', () => {
    const spawned = [];
    const fakeSpawn = (cmd, args) => {
        const child = new EventEmitter();
        child.cmd = cmd; child.args = args; child.killed = false;
        child.stdin = { writes: [], destroyed: false, write(s) { this.writes.push(s); return true; }, end() {}, on() {} };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => { child.killed = true; };
        spawned.push(child);
        return child;
    };
    const sink = keyboard.createKeyboardSink({ platform: 'win32', spawnImpl: fakeSpawn, logger: () => {} });
    sink.warmUp();
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].args.includes('keyboard-helper.ps1') || spawned[0].args.some(a => /keyboard-helper\.ps1$/.test(a)));
    assert.equal(sink.hasChild(), true);
    spawned[0].stdout.emit('data', 'READY\r\n');
    assert.equal(sink.isReady(), true);
    assert.equal(sink.send('AB_ent'), true);
    sink.send('ctrl+shift+esc');
    assert.equal(spawned.length, 1, 'must reuse the persistent helper');
    assert.equal(spawned[0].stdin.writes[0], 'T ' + b64('AB') + '\nK 13\n');
    assert.equal(spawned[0].stdin.writes[1], 'K 17,16,27\n');
    sink.close();
    assert.equal(spawned[0].killed, true);
    assert.equal(sink.hasChild(), false);
});

// ---------------- Firebase REST helpers / SSE stream ----------------

test('Firebase SSE parser handles chunk boundaries, snapshots and patches', () => {
    const p1 = fb.parseSseChunk('event: put\ndata: {"path":"/","data":{"a":{"message":"A_ent","ts":1}}}\n\nevent: keep-alive');
    assert.equal(p1.events.length, 1);
    assert.equal(p1.events[0].event, 'put');
    assert.equal(p1.rest, 'event: keep-alive');
    const state = { commands: new Map() };
    const c1 = fb.applyFirebaseEvent(p1.events[0], state);
    assert.deepEqual(c1.map(c => c.key), ['a']);
    assert.equal(c1[0].command.message, 'A_ent');

    const p2 = fb.parseSseChunk(p1.rest + '\ndata: null\n\nevent: patch\ndata: {"path":"/b","data":{"message":"B_ent","ts":2}}\n\n');
    assert.equal(p2.events.length, 2);
    assert.deepEqual(fb.applyFirebaseEvent(p2.events[0], state), []);
    const c2 = fb.applyFirebaseEvent(p2.events[1], state);
    assert.equal(c2[0].key, 'b');
    assert.equal(c2[0].command.message, 'B_ent');
    assert.equal(state.commands.size, 2);

    const removed = fb.applyFirebaseEvent({ event: 'put', data: JSON.stringify({ path: '/a', data: null }) }, state);
    assert.deepEqual(removed, [{ key: 'a', command: null }]);
    assert.equal(state.commands.size, 1);
    assert.equal(fb.cleanRoot('https://example.firebaseio.com/'), 'https://example.firebaseio.com');
    assert.equal(fb.commandsUrl('https://x.firebaseio.com/', '010'), 'https://x.firebaseio.com/desktop/010/commands.json');
    assert.equal(fb.statusUrl('https://x.firebaseio.com', '010'), 'https://x.firebaseio.com/desktop/010/status.json');
});

test('Firebase command processor executes fresh commands once and deletes stale/duplicates', async () => {
    const executed = [];
    const removed = [];
    const processor = fb.createCommandProcessor({
        maxAgeMs: 1000, now: () => 100000,
        execute: async (m) => { executed.push(m); },
        remove: async (k) => { removed.push(k); }
    });
    await processor.handle([
        { key: 'old', command: { message: 'OLD_ent', ts: 50000, id: '1' } },
        { key: 'k1', command: { message: 'FRESH_ent', ts: 99000, id: '2' } },
        { key: 'k2', command: { message: '', ts: 99500, id: '3' } }
    ]);
    await processor.handle([{ key: 'k1', command: { message: 'FRESH_ent', ts: 99000, id: '2' } }]);
    assert.deepEqual(executed, ['FRESH_ent']);
    assert.deepEqual(removed, ['old', 'k1', 'k2', 'k1']);
    await processor.pending();
});

test('Firebase command watcher streams commands from a live SSE endpoint', async () => {
    let feedRes = null;
    const srv = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(': keep-alive\n\n');
        feedRes = res;
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const received = [];
    let connected = false;
    const watcher = fb.createCommandWatcher({
        rootUrl: 'http://127.0.0.1:' + port, phone: '0100', logger: () => {},
        reconnectMin: 50, reconnectMax: 100,
        onConnection: (ok) => { connected = ok; },
        onCommands: (list) => { list.forEach(c => received.push(c.key + ':' + c.command.message)); }
    });
    try {
        watcher.start();
        const deadline = Date.now() + 3000;
        while ((!feedRes || !connected) && Date.now() < deadline) await wait(10);
        assert.ok(connected, 'watcher should connect');
        feedRes.write('event: put\ndata: ' + JSON.stringify({ path: '/', data: { c1: { message: 'ABC_ent', ts: Date.now(), id: 'x' } } }) + '\n\n');
        const deadline2 = Date.now() + 2000;
        while (!received.length && Date.now() < deadline2) await wait(10);
        assert.deepEqual(received, ['c1:ABC_ent']);
        assert.equal(watcher.isConnected(), true);
    } finally {
        watcher.stop();
        try { if (feedRes) feedRes.end(); } catch (e) { /* ignore */ }
        await new Promise(r => srv.close(r));
    }
});

// ---------------- Desktop agent ----------------

test('agent signs in with the mobile-created Firebase account, keeps no password, and logs out banned accounts', async () => {
    const usersDb = {
        '01000000005': { name: 'Test User', password: 'pw123', expiryDate: '2099-01-01' },
        '01000000006': { name: 'Banned', password: 'x', isBanned: true }
    };
    const fetchImpl = async (url) => {
        const m = String(url).match(/\/users\/([^/]+)\.json/);
        if (!m) return { ok: false, status: 404 };
        return { ok: true, status: 200, json: async () => usersDb[decodeURIComponent(m[1])] || null };
    };
    const saved = [];
    const sink = { sent: [], warmUp() {}, send(m) { this.sent.push(m); return true; }, close() {} };
    const agent = createAgent({
        fetchImpl, sink, save: (s) => saved.push(s), logger: () => {},
        settings: { channels: { internet: false, lan: false, bluetooth: false, auto: false } }
    });

    let wrong = await agent.login('01000000005', 'wrong');
    assert.equal(wrong.ok, false);
    assert.equal(wrong.error, 'bad-credentials');
    let missing = await agent.login('', '');
    assert.equal(missing.ok, false);
    let banned = await agent.login('01000000006', 'x');
    assert.equal(banned.ok, false);
    assert.equal(banned.error, 'banned');
    assert.equal(agent.getState().signedIn, false);

    const ok = await agent.login('01000000005', 'pw123');
    assert.equal(ok.ok, true);
    let st = agent.getState();
    assert.equal(st.signedIn, true);
    assert.equal(st.account.phone, '01000000005');
    assert.equal(st.account.name, 'Test User');
    assert.equal(st.account.expired, false);
    assert.equal(JSON.stringify(saved[saved.length - 1]).includes('pw123'), false, 'password must never be persisted');
    assert.equal(JSON.stringify(agent.getSettings()).includes('pw123'), false);

    // Server-side ban is picked up by the periodic account refresh -> forced logout
    let logoutReason = '';
    agent.on('logout', (info) => { logoutReason = info.reason; });
    usersDb['01000000005'].isBanned = true;
    const refresh = await agent.refreshAccount();
    assert.equal(refresh.ok, false);
    assert.equal(refresh.error, 'banned');
    assert.equal(logoutReason, 'banned');
    assert.equal(agent.getState().signedIn, false);
    await agent.shutdown();
});

test('agent auto-selects a paired Bluetooth COM port, consumes newline-delimited messages and types them', async () => {
    class FakeSerial extends EventEmitter {
        static async list() { return [{ path: 'COM7', manufacturer: 'Bluetooth SPP', friendlyName: 'BT Scanner', pnpId: '' }]; }
        constructor(opts) { super(); this.opts = opts; this.isOpen = false; FakeSerial.last = this; }
        open(cb) { this.isOpen = true; setImmediate(() => cb(null)); }
        close(cb) { this.isOpen = false; if (cb) cb(); this.emit('close'); }
    }
    const saved = [];
    const sink = { sent: [], warmUp() {}, send(m) { this.sent.push(m); return true; }, close() {} };
    const agent = createAgent({
        fetchImpl: async () => ({ ok: false, status: 0 }), sink, SerialPort: FakeSerial, logger: () => {},
        save: (s) => saved.push(s), lanPort: 18899, mdns: false,
        settings: {
            session: { phone: '01000000009', name: 'BT', expiry: '', loggedInAt: 1 },
            channels: { internet: false, lan: false, bluetooth: true, auto: true },
            bluetooth: { port: '', baudRate: 9600 }, autoLaunch: false
        }
    });
    try {
        agent.start();
        for (let i = 0; i < 100 && !(FakeSerial.last && FakeSerial.last.isOpen); i++) await wait(10);
        assert.ok(FakeSerial.last && FakeSerial.last.isOpen, 'serial port should open automatically');
        assert.equal(FakeSerial.last.opts.path, 'COM7');
        assert.equal(agent.getState().channels.bluetooth.port, 'COM7');
        assert.equal(agent.getState().channels.bluetooth.connected, true);
        FakeSerial.last.emit('data', Buffer.from('BEEP_ent\r\nSECOND_ent\r\n'));
        await wait(30);
        assert.deepEqual(sink.sent, ['BEEP_ent', 'SECOND_ent']);
        assert.equal(agent.getState().online, true);
        assert.equal(agent.getState().lastCommand.source, 'bluetooth');
        assert.ok(saved.some(s => s.bluetooth && s.bluetooth.port === 'COM7'));
        // partial fragment is flushed after the idle window
        FakeSerial.last.emit('data', Buffer.from('PARTIAL'));
        await wait(260);
        assert.deepEqual(sink.sent, ['BEEP_ent', 'SECOND_ent', 'PARTIAL']);
    } finally {
        await agent.shutdown();
    }
});

test('LAN bridge forwards authorized input to the agent callback and reports client counts', async () => {
    const { WebSocket } = require('ws');
    const inputs = [];
    const counts = [];
    const srv = await bridge.createBridgeServer({
        port: 18766, host: '127.0.0.1', mdns: false, logger: () => {},
        onInput: (m) => { inputs.push(m); },
        onClientsChange: (c) => { counts.push(c); }
    });
    try {
        const ws = new WebSocket('ws://127.0.0.1:' + srv.port);
        const ackPromise = new Promise((resolve, reject) => {
            ws.on('open', () => ws.send(JSON.stringify({ v: 1, type: 'input', id: 'i1', message: 'HELLO_ent' })));
            ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'ack' && m.id === 'i1') resolve(m); });
            ws.on('error', reject);
        });
        const ack = await ackPromise;
        assert.equal(ack.ok, true);
        assert.deepEqual(inputs, ['HELLO_ent']);
        assert.ok(counts.includes(1));
        ws.close();
        for (let i = 0; i < 100 && counts[counts.length - 1] !== 0; i++) await wait(10);
        assert.equal(counts[counts.length - 1], 0);
    } finally {
        srv.close();
    }
});
