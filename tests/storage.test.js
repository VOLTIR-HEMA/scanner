'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../js/storage.js');

function fakeStorage(initial) {
    const m = new Map(Object.entries(initial || {}));
    return {
        get length() { return m.size; },
        key(i) { return Array.from(m.keys())[i] ?? null; },
        getItem(k) { return m.has(k) ? m.get(k) : null; },
        setItem(k, v) { m.set(k, String(v)); },
        removeItem(k) { m.delete(k); },
        clear() { m.clear(); },
        _dump() { return Object.fromEntries(m.entries()); }
    };
}

test('profile isolation: each account keeps its own invoices and settings', () => {
    const storage = fakeStorage();
    const store = createStore({ storage });
    store.setProfile('01000000001');
    store.setJSON('v_slots', [['A1']]);
    store.setJSON('userButtons', [{ name: 'A', cmd: 'f8' }]);
    store.setProfile('01000000002');
    assert.deepEqual(store.getJSON('v_slots', []), []);
    assert.deepEqual(store.getJSON('userButtons', []), []);
    store.setJSON('v_slots', [['B1'], ['B2']]);
    store.setProfile('01000000001');
    assert.deepEqual(store.getJSON('v_slots', []), [['A1']]);
    assert.deepEqual(store.getJSON('userButtons', []), [{ name: 'A', cmd: 'f8' }]);
    store.setProfile('01000000002');
    assert.deepEqual(store.getJSON('v_slots', []), [['B1'], ['B2']]);
});

test('legacy unscoped invoice keys are migrated into the active profile', () => {
    const storage = fakeStorage({ v_slots: JSON.stringify([['OLD']]), v_slot_names: JSON.stringify(['قديمة']) });
    const store = createStore({ storage });
    store.setProfile('01000000009');
    assert.deepEqual(store.getJSON('v_slots', []), [['OLD']]);
    assert.deepEqual(store.getJSON('v_slot_names', []), ['قديمة']);
    // Legacy keys are moved (not copied) so another account on the same device starts clean.
    store.setProfile('01000000010');
    assert.deepEqual(store.getJSON('v_slots', []), []);
    assert.deepEqual(store.getJSON('v_slot_names', []), []);
    store.setProfile('01000000009');
    assert.deepEqual(store.getJSON('v_slots', []), [['OLD']]);
});

test('session keys are machine-level and logout keeps profile invoices', () => {
    const storage = fakeStorage();
    const store = createStore({ storage });
    store.setSession({ phone: '01000000001', name: 'User A', expiry: '9999999999999' });
    store.setProfile('01000000001');
    store.setJSON('v_slots', [['INV-1']]);
    assert.equal(store.currentPhone(), '01000000001');
    // Session keys are not duplicated inside the profile namespace
    assert.equal(storage.getItem('js.01000000001.v_phone'), null);
    store.clearSession();
    assert.equal(store.currentPhone(), null);
    store.setProfile('01000000001');
    assert.deepEqual(store.getJSON('v_slots', []), [['INV-1']]);
});

test('outbox coalesces repeated PATCH requests and flushes with retry/drop rules', async () => {
    const storage = fakeStorage();
    const store = createStore({ storage, migrateLegacy: false });
    store.setProfile('p1');
    store.queueRequest({ url: 'https://x/users/1.json', method: 'PATCH', body: { n: 1 } });
    store.queueRequest({ url: 'https://x/users/1.json', method: 'PATCH', body: { n: 2 } });
    store.queueRequest({ url: 'https://x/other.json', method: 'POST', body: { z: 1 } });
    const q = store.getOutbox();
    assert.equal(q.length, 2);
    assert.equal(q[0].body, JSON.stringify({ n: 2 }));

    const calls = [];
    const failing = async (url, init) => { calls.push(url); if (url.includes('users')) return { ok: false, status: 503 }; return { ok: true, status: 200 }; };
    const r1 = await store.flushOutbox(failing);
    assert.equal(r1.sent, 1);
    assert.equal(r1.failed, 1);
    assert.equal(store.getOutbox().length, 1);
    assert.equal(store.getOutbox()[0].attempts, 1);

    const ok = async () => ({ ok: true, status: 200 });
    const r2 = await store.flushOutbox(ok);
    assert.equal(r2.sent, 1);
    assert.equal(r2.pending, 0);
    assert.equal(store.getOutbox().length, 0);

    // 4xx (except 408/429) is permanent and dropped
    store.queueRequest({ url: 'https://x/bad', method: 'PATCH', body: { a: 1 } });
    const r3 = await store.flushOutbox(async () => ({ ok: false, status: 400 }));
    assert.equal(r3.pending, 0);
});

test('backup export/import round-trips profile invoices and rejects invalid files', () => {
    const storeA = createStore({ storage: fakeStorage(), migrateLegacy: false });
    storeA.setProfile('acc1');
    storeA.setJSON('v_slots', [['1', '2']]);
    storeA.setJSON('v_slot_names', ['فاتورة 1']);
    storeA.setJSON('v_pro_slots', [['P1']]);
    storeA.setJSON('userButtons', [{ name: 'حفظ', cmd: 'f9' }]);
    const backup = storeA.exportBackup();
    assert.equal(backup.app, 'just-scan');
    assert.equal(backup.profile, 'acc1');
    const text = JSON.stringify(backup);

    const storeB = createStore({ storage: fakeStorage(), migrateLegacy: false });
    storeB.setProfile('acc2');
    const count = storeB.importBackup(text);
    assert.equal(count, 4);
    assert.deepEqual(storeB.getJSON('v_slots', []), [['1', '2']]);
    assert.deepEqual(storeB.getJSON('v_pro_slots', []), [['P1']]);
    assert.deepEqual(storeB.getJSON('userButtons', []), [{ name: 'حفظ', cmd: 'f9' }]);
    assert.throws(() => storeB.importBackup('{bad json'));
    assert.throws(() => storeB.importBackup(JSON.stringify({ app: 'other', data: {} })));
});

test('offline credentials are salted+hashed and never stored in plaintext', async () => {
    const storage = fakeStorage();
    const store = createStore({ storage, migrateLegacy: false });
    await store.cacheCredential('01000000001', 's3cret-pass', { name: 'Ali', activity: 'store', expiryDate: '123456' });
    const raw = JSON.stringify(storage._dump());
    assert.ok(!raw.includes('s3cret-pass'), 'password must not be stored in plaintext');
    const ok = await store.verifyOffline('01000000001', 's3cret-pass');
    assert.equal(ok.name, 'Ali');
    assert.equal(ok.offline, true);
    assert.equal(await store.verifyOffline('01000000001', 'wrong'), null);
    assert.equal(await store.verifyOffline('01000000002', 's3cret-pass'), null);
});

test('init restores profile keys from IndexedDB when localStorage cache is empty', async () => {
    // Minimal in-memory IndexedDB stub supporting open + object stores used by the store.
    const dbs = new Map();
    const idb = {
        open(name) {
            const req = {};
            setImmediate(() => {
                if (!dbs.has(name)) {
                    const data = { kv: new Map(), invoices: new Map() };
                    dbs.set(name, data);
                    req.result = makeDb(data);
                    if (req.onupgradeneeded) req.onupgradeneeded();
                } else {
                    req.result = makeDb(dbs.get(name));
                }
                if (req.onsuccess) req.onsuccess();
            });
            return req;
        }
    };
    function makeDb(data) {
        return {
            objectStoreNames: { contains: (n) => !!data[n] },
            createObjectStore: (n) => { if (!data[n]) data[n] = new Map(); },
            transaction(storeName) {
                const tx = {};
                const store = {
                    put(val) { data[storeName].set(val.key ?? val.id, val); return { result: true }; },
                    delete(key) { data[storeName].delete(key); return { result: true }; },
                    getAll() { return { result: Array.from(data[storeName].values()) }; }
                };
                setImmediate(() => { if (tx.oncomplete) tx.oncomplete(); });
                return Object.assign(tx, { objectStore: () => store });
            }
        };
    }

    const storage = fakeStorage();
    const store1 = createStore({ storage, indexedDB: idb, migrateLegacy: false });
    store1.setProfile('acc9');
    store1.setJSON('v_slots', [['X']]);
    store1.setJSON('v_pro_slots', [['Y']]);
    await new Promise(r => setTimeout(r, 20));

    // Simulate cleared localStorage cache; IndexedDB still has the data.
    storage.clear();
    const store2 = createStore({ storage, indexedDB: idb, migrateLegacy: false });
    const res = await store2.init('acc9');
    assert.equal(res.idb, true);
    assert.ok(res.restored >= 2);
    assert.deepEqual(store2.getJSON('v_slots', []), [['X']]);
    assert.deepEqual(store2.getJSON('v_pro_slots', []), [['Y']]);
});
