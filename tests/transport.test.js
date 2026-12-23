'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMessage, toSerialString, normalizeBridgeUrl, toBridgeFrame, createManager, createLanLink } = require('../js/transport.js');
const updater = require('../js/updater.js');

function fakeStore() {
    const data = {};
    return {
        getJSON(k, d) { return k in data ? JSON.parse(JSON.stringify(data[k])) : d; },
        setJSON(k, v) { data[k] = JSON.parse(JSON.stringify(v)); },
        _data: data
    };
}

class FakeWS {
    static instances = [];
    constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.sent = [];
        this.closed = false;
        FakeWS.instances.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; this.readyState = 3; if (this.onclose) this.onclose(); }
    open() { this.readyState = 1; if (this.onopen) this.onopen(); }
    serverSend(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }); }
}

test('message parsing matches the legacy bridge protocol', () => {
    assert.deepEqual(parseMessage('12345_ent'), { text: '12345', enter: true });
    assert.deepEqual(parseMessage('enter'), { key: 'enter', special: 'Enter' });
    assert.deepEqual(parseMessage('f8'), { key: 'f8', special: 'F8' });
    assert.deepEqual(parseMessage('abc'), { text: 'abc', enter: false });
    assert.equal(toSerialString('12345_ent'), '12345\r');
    assert.equal(toSerialString('enter'), '\r');
    assert.equal(toSerialString('esc'), '\x1b');
    assert.equal(toSerialString('f8'), '');
    assert.equal(normalizeBridgeUrl('192.168.1.7:8765/'), 'ws://192.168.1.7:8765');
    assert.equal(normalizeBridgeUrl('http://pc.local:8765'), 'ws://pc.local:8765');
    assert.equal(normalizeBridgeUrl('wss://bridge.example/ws/'), 'wss://bridge.example/ws');
    const frame = toBridgeFrame('A1_ent', 'tok');
    assert.equal(frame.type, 'input');
    assert.equal(frame.message, 'A1_ent');
    assert.equal(frame.token, 'tok');
});

test('LAN link reconnects with backoff and flushes its internal queue on open', () => {
    FakeWS.instances = [];
    const states = [];
    const timers = [];
    const link = createLanLink({
        url: 'ws://10.0.0.5:8765', WebSocket: FakeWS, autoReconnect: true,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: () => {}, onStatus: (s) => states.push(s)
    });
    assert.equal(link.send('A_ent'), false); // queues and starts connecting
    const ws1 = FakeWS.instances[0];
    ws1.open();
    assert.equal(ws1.sent.length, 1);
    assert.equal(ws1.sent[0].message, 'A_ent');
    ws1.close();
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 1000);
    timers[0].fn();
    const ws2 = FakeWS.instances[1];
    assert.ok(ws2);
    ws2.close();
    assert.equal(timers[1].ms, 2000); // exponential backoff
    link.close();
    assert.equal(timers.length, 2); // no reconnect after explicit close
    assert.deepEqual(states.slice(0, 3), ['connecting', 'connected', 'disconnected']);
});

test('LAN is offline-first: queues while disconnected, flushes on connect, and fans out to multiple bridges', async () => {
    FakeWS.instances = [];
    const fetchCalls = [];
    const store = fakeStore();
    const m = createManager({
        WebSocket: FakeWS, store, getPhone: () => '01000000001', autoReconnect: false,
        fetch: async (url, init) => { fetchCalls.push({ url, init }); return { ok: true, status: 200 }; }
    });
    m.setChannel('firebase', false);
    m.setChannel('ntfy', false);
    m.addBridge('192.168.1.10:8765', 'PC-1');
    assert.equal(m.getBridges()[0].url, 'ws://192.168.1.10:8765');
    assert.equal(m.status().lan, 0);
    const r1 = m.send('111_ent');
    assert.equal(r1.queued, true);
    assert.equal(m.status().pending, 1);
    assert.equal(store.getJSON('transport_pending', []).length, 1);

    const wsA = FakeWS.instances[0];
    wsA.open(); // flushes pending over LAN
    await new Promise(r => setTimeout(r, 0));
    assert.equal(m.status().pending, 0);
    assert.equal(wsA.sent.length, 1);
    assert.equal(wsA.sent[0].message, '111_ent');
    assert.equal(fetchCalls.length, 0);

    m.addBridge('192.168.1.11:8765', 'PC-2');
    const wsB = FakeWS.instances[1];
    wsB.open();
    const r2 = m.send('222_ent');
    assert.equal(r2.lan, 2);
    assert.equal(wsA.sent.length, 2);
    assert.equal(wsB.sent.length, 1);
    assert.equal(wsB.sent[0].message, '222_ent');
    assert.equal(m.status().lan, 2);
    m.destroy();
});

test('ntfy cloud relay is only a fallback when no local transport is connected', async () => {
    FakeWS.instances = [];
    const fetchCalls = [];
    let failNext = false;
    const store = fakeStore();
    const m = createManager({
        WebSocket: FakeWS, store, getPhone: () => '01000000001', autoReconnect: false,
        fetch: async (url, init) => {
            fetchCalls.push({ url, init });
            if (failNext) throw new Error('offline');
            return { ok: true, status: 200 };
        }
    });
    m.setChannel('firebase', false); // exercise the legacy ntfy relay on its own
    const r = m.send('333_ent');
    assert.equal(r.ntfy, true);
    await new Promise(res => setTimeout(res, 0));
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'https://ntfy.sh/voltir_01000000001');
    assert.equal(fetchCalls[0].init.body, '333_ent');

    // No phone -> no cloud fallback -> queued locally
    const store2 = fakeStore();
    const m2 = createManager({ WebSocket: FakeWS, store: store2, getPhone: () => null, autoReconnect: false, fetch: async () => ({ ok: true }) });
    assert.equal(m2.send('444_ent').queued, true);
    assert.equal(m2.getPending().length, 1);
    m2.destroy();

    // Cloud failure re-queues, then flushViaNtfy drains when back online
    failNext = true;
    m.send('555_ent');
    await new Promise(res => setTimeout(res, 5));
    assert.equal(m.getPending().length, 1);
    failNext = false;
    const flushed = await m.flushViaNtfy();
    assert.equal(flushed, 1);
    assert.equal(m.getPending().length, 0);
    m.destroy();
});

test('Firebase is the preferred cloud channel for the desktop agent, with ntfy fallback and presence discovery', async () => {
    FakeWS.instances = [];
    const calls = [];
    let failFirebase = false;
    let failNtfy = false;
    const FB = 'https://just-scan-19ce1-default-rtdb.firebaseio.com/desktop/01000000002/commands.json';
    const fetchImpl = async (url, init) => {
        calls.push({ url, init });
        if (url === FB) { if (failFirebase) throw new Error('offline'); return { ok: true, status: 200 }; }
        if (url.startsWith('https://ntfy.sh/')) { if (failNtfy) throw new Error('offline'); return { ok: true, status: 200 }; }
        if (url.endsWith('/desktop/01000000002/status.json')) {
            return { ok: true, status: 200, json: async () => ({ online: true, device: 'PC-Office', lan: { urls: ['ws://192.168.1.20:8765'] } }) };
        }
        return { ok: true, status: 200 };
    };
    const m = createManager({ WebSocket: FakeWS, store: fakeStore(), getPhone: () => '01000000002', autoReconnect: false, fetch: fetchImpl });

    // Default: no local link -> Firebase command queue (POST /desktop/<phone>/commands.json)
    const r = m.send('777_ent');
    assert.equal(r.firebase, true);
    assert.equal(r.queued, false);
    await new Promise(res => setTimeout(res, 0));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, FB);
    assert.equal(calls[0].init.method, 'POST');
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.message, '777_ent');
    assert.ok(body.ts > 0 && body.id);
    assert.equal(m.status().firebase, true);
    assert.equal(m.status().connected, true);

    // Firebase failure falls back to ntfy in the same send
    calls.length = 0;
    failFirebase = true;
    m.send('888_ent');
    await new Promise(res => setTimeout(res, 0));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, FB);
    assert.equal(calls[1].url, 'https://ntfy.sh/voltir_01000000002');
    assert.equal(calls[1].init.body, '888_ent');

    // Both clouds failing re-queues once; flushViaCloud tries Firebase first again
    calls.length = 0;
    failNtfy = true;
    m.send('999_ent');
    await new Promise(res => setTimeout(res, 5));
    assert.equal(m.getPending().length, 1);
    failFirebase = false;
    failNtfy = false;
    calls.length = 0;
    const flushed = await m.flushViaNtfy();
    assert.equal(flushed, 1);
    assert.equal(calls[0].url, FB);
    assert.equal(JSON.parse(calls[0].init.body).message, '999_ent');
    assert.equal(m.getPending().length, 0);

    // Auto-discovery on the phone falls back to the PC presence record in Firebase
    calls.length = 0;
    const found = await m.discover(100);
    assert.equal(found.length, 1);
    assert.equal(found[0].name, 'Just Scan — PC-Office');
    assert.deepEqual(found[0].urls, ['ws://192.168.1.20:8765']);
    assert.equal(found[0].source, 'firebase');
    assert.equal(calls[0].url, 'https://just-scan-19ce1-default-rtdb.firebaseio.com/desktop/01000000002/status.json');
    m.destroy();
});

test('Web Serial transport writes CR-terminated payloads offline (no network)', async () => {
    const writes = [];
    const fakePort = {
        open: async () => {},
        close: async () => {},
        writable: { getWriter: () => ({ write: async (data) => { writes.push(new TextDecoder().decode(data)); }, releaseLock: () => {} }) }
    };
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: { serial: { requestPort: async () => fakePort } }, configurable: true, writable: true });
    try {
        const m = createManager({ WebSocket: FakeWS, store: fakeStore(), getPhone: () => '0100', autoReconnect: false, fetch: async () => { throw new Error('must not use network'); } });
        await m.connectSerial();
        assert.equal(m.status().serial, true);
        const r = m.send('ABC123_ent');
        assert.equal(r.serial, true);
        m.send('enter');
        await new Promise(res => setTimeout(res, 10));
        assert.deepEqual(writes, ['ABC123\r', '\r']);
        await m.disconnectSerial();
        assert.equal(m.status().serial, false);
        m.destroy();
    } finally {
        if (desc) Object.defineProperty(globalThis, 'navigator', desc);
        else delete globalThis.navigator;
    }
});

test('updater version comparison', async () => {
    assert.equal(updater.compareVersions('4.2.0', '4.1.0'), 1);
    assert.equal(updater.compareVersions('v4.1.0', '4.1.0'), 0);
    assert.equal(updater.compareVersions('4.0.9', '4.1.0'), -1);
    assert.equal(updater.compareVersions('4.1.0', '4.1'), 0);
    const info = await updater.check({
        currentVersion: '4.1.0',
        fetchImpl: async () => ({ ok: true, json: async () => ({ tag_name: 'v4.2.0', html_url: 'https://github.com/VOLTIR-HEMA/scanner/releases/tag/v4.2.0', assets: [{ browser_download_url: 'https://example.com/setup.exe' }], body: 'notes' }) })
    });
    assert.equal(info.updateAvailable, true);
    assert.equal(info.latest, '4.2.0');
    assert.equal(info.downloadUrl, 'https://example.com/setup.exe');
    const same = await updater.check({ currentVersion: '4.2.0', fetchImpl: async () => ({ ok: true, json: async () => ({ tag_name: 'v4.2.0', html_url: 'u' }) }) });
    assert.equal(same.updateAvailable, false);
});
