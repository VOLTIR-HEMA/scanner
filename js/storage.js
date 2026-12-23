/*
 * Just Scan - offline-first local storage (IndexedDB + localStorage mirror)
 * - Per-account profile isolation: keys live under "js.<profile>.<key>"
 * - Legacy unscoped keys (v_slots, userButtons, ...) are migrated on first read
 * - Offline outbox for cloud sync (coalesces repeated PATCH/PUT per URL)
 * - JSON export / import backup
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.JSStorage = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const SESSION_KEYS = ['v_phone', 'v_name', 'v_expiry'];
    const BACKUP_KEYS = ['v_slots', 'v_slot_names', 'v_pro_slots', 'v_pro_slot_names', 'userButtons', 'lastUpdate', 'transport_config', 'transport_pending'];
    const AUTH_PREFIX = 'js.auth.';

    function sanitizeProfile(p) {
        return String(p == null ? '' : p).replace(/[^a-zA-Z0-9_-]/g, '') || 'local';
    }

    function hex(buf) {
        return Array.prototype.map.call(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
    }

    function fallbackHash(str) {
        // Non-crypto fallback for environments without SubtleCrypto (older WebViews).
        let h1 = 0x811c9dc5, h2 = 0x01000193;
        for (let i = 0; i < str.length; i++) {
            const c = str.charCodeAt(i);
            h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
            h2 = Math.imul(h2 + c, 2246822519) >>> 0;
        }
        return ('00000000' + h1.toString(16)).slice(-8) + ('00000000' + h2.toString(16)).slice(-8);
    }

    async function hashPassword(password, salt) {
        const data = 'justscan:' + salt + ':' + password;
        try {
            if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
                const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
                return hex(digest);
            }
        } catch (e) { /* fall through */ }
        return fallbackHash(data);
    }

    function randomSalt() {
        try {
            if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
                const a = new Uint8Array(16);
                crypto.getRandomValues(a);
                return hex(a.buffer);
            }
        } catch (e) { /* ignore */ }
        return Math.random().toString(36).slice(2) + Date.now().toString(36);
    }

    function createStore(opts) {
        opts = opts || {};
        let storage = opts.storage || null;
        const idbFactory = opts.indexedDB || null;
        const mem = {};
        let profile = 'local';
        let dbPromise = null;
        let flushing = null;

        function rawGet(k) {
            try { return storage ? storage.getItem(k) : (k in mem ? mem[k] : null); } catch (e) { return null; }
        }
        function rawSet(k, v) {
            v = String(v);
            try { if (storage) storage.setItem(k, v); else mem[k] = v; } catch (e) { mem[k] = v; }
        }
        function rawDel(k) {
            try { if (storage) storage.removeItem(k); else delete mem[k]; } catch (e) { delete mem[k]; }
        }
        function rawKeys() {
            const out = [];
            try {
                if (storage && typeof storage.length === 'number') {
                    for (let i = 0; i < storage.length; i++) { const k = storage.key(i); if (k) out.push(k); }
                } else if (!storage) {
                    return Object.keys(mem);
                }
            } catch (e) { /* ignore */ }
            return out;
        }

        function pfx() { return 'js.' + profile + '.'; }
        function setProfile(p) { profile = sanitizeProfile(p); return profile; }
        function getProfile() { return profile; }
        function currentPhone() { return rawGet('v_phone') || null; }

        // ---- IndexedDB helpers (best-effort, never throw to callers) ----
        function openDb() {
            if (!idbFactory) return Promise.resolve(null);
            if (dbPromise) return dbPromise;
            dbPromise = new Promise(resolve => {
                try {
                    const req = idbFactory.open('justscan_' + profile, 1);
                    req.onupgradeneeded = () => {
                        const db = req.result;
                        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
                        if (!db.objectStoreNames.contains('invoices')) db.createObjectStore('invoices', { keyPath: 'id' });
                    };
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => resolve(null);
                } catch (e) { resolve(null); }
            });
            return dbPromise;
        }
        async function idbTx(storeName, mode, fn) {
            const db = await openDb();
            if (!db) return null;
            return new Promise(resolve => {
                try {
                    const tx = db.transaction(storeName, mode);
                    const store = tx.objectStore(storeName);
                    const req = fn(store);
                    tx.oncomplete = () => resolve(req && 'result' in req ? req.result : true);
                    tx.onerror = () => resolve(null);
                    tx.onabort = () => resolve(null);
                } catch (e) { resolve(null); }
            });
        }
        async function idbGetAll(storeName) {
            const res = await idbTx(storeName, 'readonly', s => s.getAll());
            return Array.isArray(res) ? res : [];
        }

        function snapshotInvoices(key) {
            // Mirror invoice arrays into a dedicated IndexedDB object store for durability.
            const map = { v_slots: 'sales', v_pro_slots: 'purchases' };
            const id = map[key];
            if (!id) return;
            let items;
            try { items = JSON.parse(rawGet(pfx() + key) || '[]'); } catch (e) { return; }
            const namesRaw = rawGet(pfx() + (key === 'v_slots' ? 'v_slot_names' : 'v_pro_slot_names'));
            let names = [];
            try { names = namesRaw ? JSON.parse(namesRaw) : []; } catch (e) { names = []; }
            idbTx('invoices', 'readwrite', s => s.put({ id, items, names, updatedAt: Date.now() }));
        }

        // ---- Profile-scoped KV (session keys stay machine-level / unscoped) ----
        function getItem(key) {
            if (SESSION_KEYS.indexOf(key) >= 0) return rawGet(key);
            let v = rawGet(pfx() + key);
            if (v === null && opts.migrateLegacy !== false) {
                const legacy = rawGet(key);
                // Move the old unscoped key into the first profile that claims it, so other
                // accounts on the same device never inherit another user's invoices.
                if (legacy !== null) { rawSet(pfx() + key, legacy); rawDel(key); v = legacy; }
            }
            return v;
        }
        function setItem(key, value) {
            if (SESSION_KEYS.indexOf(key) >= 0) { rawSet(key, value); return; }
            rawSet(pfx() + key, value);
            const v = String(value);
            idbTx('kv', 'readwrite', s => s.put({ key: key, value: v, updatedAt: Date.now() }));
            if (key === 'v_slots' || key === 'v_pro_slots') snapshotInvoices(key);
        }
        function removeItem(key) {
            if (SESSION_KEYS.indexOf(key) >= 0) { rawDel(key); return; }
            rawDel(pfx() + key); idbTx('kv', 'readwrite', s => s.delete(key));
        }
        function getJSON(key, fallback) {
            try {
                const v = getItem(key);
                if (v === null) return fallback;
                const parsed = JSON.parse(v);
                return parsed === null || parsed === undefined ? fallback : parsed;
            } catch (e) { return fallback; }
        }
        function setJSON(key, value) { setItem(key, JSON.stringify(value)); }

        async function init(profileId) {
            if (profileId !== undefined && profileId !== null && profileId !== '') setProfile(profileId);
            const db = await openDb();
            if (!db) return { restored: 0, idb: false };
            let restored = 0;
            const rows = await idbGetAll('kv');
            rows.forEach(rec => {
                if (rec && rec.key && rawGet(pfx() + rec.key) === null) { rawSet(pfx() + rec.key, rec.value); restored++; }
            });
            // Restore invoice snapshots if raw values are missing
            const snaps = await idbGetAll('invoices');
            for (const snap of snaps) {
                const key = snap.id === 'purchases' ? 'v_pro_slots' : 'v_slots';
                const namesKey = snap.id === 'purchases' ? 'v_pro_slot_names' : 'v_slot_names';
                if (rawGet(pfx() + key) === null && Array.isArray(snap.items)) { rawSet(pfx() + key, JSON.stringify(snap.items)); restored++; }
                if (rawGet(pfx() + namesKey) === null && Array.isArray(snap.names) && snap.names.length) { rawSet(pfx() + namesKey, JSON.stringify(snap.names)); restored++; }
            }
            return { restored, idb: true };
        }

        // ---- Offline outbox for cloud sync ----
        function getOutbox() { return getJSON('__outbox', []); }
        function queueRequest(req) {
            let q = getOutbox();
            const method = (req.method || 'PATCH').toUpperCase();
            const body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body == null ? {} : req.body);
            const item = {
                id: req.id || (Date.now().toString(36) + Math.random().toString(36).slice(2, 8)),
                url: req.url, method: method, body: body, ts: Date.now(), attempts: 0
            };
            // Coalesce repeated state pushes (PATCH/PUT) to the same URL: keep the newest body.
            let replaced = false;
            if (method === 'PATCH' || method === 'PUT') {
                q = q.map(old => {
                    if (!replaced && old.url === req.url && old.method === method) { replaced = true; return { ...item, id: old.id, attempts: old.attempts || 0 }; }
                    return old;
                });
            }
            if (!replaced) q.push(item);
            if (q.length > 100) q = q.slice(-100);
            setJSON('__outbox', q);
            return item;
        }
        function flushOutbox(fetchImpl) {
            if (flushing) return flushing;
            const f = fetchImpl || opts.fetch || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
            if (!f) return Promise.resolve({ sent: 0, failed: 0, pending: getOutbox().length });
            const q = getOutbox().slice();
            if (!q.length) return Promise.resolve({ sent: 0, failed: 0, pending: 0 });
            flushing = (async () => {
                let sent = 0, failed = 0;
                const keep = [];
                const doneIds = new Set();
                for (const it of q) {
                    try {
                        const res = await f(it.url, { method: it.method, body: it.body, headers: { 'Content-Type': 'application/json' } });
                        const status = res && typeof res.status === 'number' ? res.status : (res && res.ok ? 200 : 0);
                        if (res && res.ok) { sent++; doneIds.add(it.id); continue; }
                        if (status >= 400 && status < 500 && status !== 408 && status !== 429) { doneIds.add(it.id); continue; }
                        failed++; keep.push({ ...it, attempts: (it.attempts || 0) + 1, lastError: 'http_' + status });
                    } catch (e) {
                        failed++; keep.push({ ...it, attempts: (it.attempts || 0) + 1, lastError: String(e && e.message || e) });
                    }
                }
                // Re-read queue in case new items were queued while flushing.
                const snapshot = new Map(q.map(i => [i.id, i]));
                const keepMap = new Map(keep.map(i => [i.id, i]));
                const merged = [];
                const seen = new Set();
                getOutbox().forEach(it => {
                    if (doneIds.has(it.id) || seen.has(it.id)) return;
                    seen.add(it.id);
                    const k = keepMap.get(it.id);
                    if (!k) { merged.push(it); return; }
                    const old = snapshot.get(it.id);
                    const newer = old && old.body !== it.body;
                    merged.push(newer ? { ...it, attempts: k.attempts, lastError: k.lastError } : k);
                });
                setJSON('__outbox', merged.slice(-100));
                flushing = null;
                return { sent, failed, pending: getOutbox().length };
            })();
            return flushing;
        }

        // ---- Backup export / import ----
        function exportBackup() {
            const data = {};
            const keys = BACKUP_KEYS.slice();
            rawKeys().forEach(k => {
                if (k.indexOf(pfx()) === 0) {
                    const short = k.slice(pfx().length);
                    if (short !== '__outbox' && keys.indexOf(short) < 0) keys.push(short);
                }
            });
            keys.forEach(k => { const v = getItem(k); if (v !== null) data[k] = v; });
            return { app: 'just-scan', schema: 1, profile: profile, exportedAt: new Date().toISOString(), data: data };
        }
        function importBackup(obj) {
            if (typeof obj === 'string') obj = JSON.parse(obj);
            if (!obj || obj.app !== 'just-scan' || !obj.data || typeof obj.data !== 'object') {
                throw new Error('ملف نسخة احتياطية غير صالح');
            }
            let count = 0;
            Object.keys(obj.data).forEach(k => {
                if (k === '__outbox' || k.indexOf('__') === 0) return;
                const v = obj.data[k];
                setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
                count++;
            });
            return count;
        }

        // ---- Session (machine-level, never holds invoice data) ----
        function getSession() {
            return { phone: rawGet('v_phone'), name: rawGet('v_name'), expiry: rawGet('v_expiry') };
        }
        function setSession(user) {
            if (user.phone != null) rawSet('v_phone', user.phone);
            if (user.name != null) rawSet('v_name', user.name);
            if (user.expiry != null) rawSet('v_expiry', String(user.expiry));
        }
        function clearSession() { SESSION_KEYS.forEach(rawDel); }

        // ---- Offline credential cache (hashed; stored outside profile namespace) ----
        function authKey(phone) { return AUTH_PREFIX + String(phone || '').replace(/[^0-9A-Za-z_+-]/g, ''); }
        async function cacheCredential(phone, password, user) {
            if (!phone || !password || !user) return;
            const salt = randomSalt();
            const hash = await hashPassword(password, salt);
            const rec = { phone: String(phone), name: user.name || '', activity: user.activity || '', expiry: String(user.expiryDate || user.expiry || ''), hash: hash, salt: salt, cachedAt: Date.now() };
            rawSet(authKey(phone), JSON.stringify(rec));
        }
        async function verifyOffline(phone, password) {
            if (!phone || !password) return null;
            let rec = null;
            try { rec = JSON.parse(rawGet(authKey(phone)) || 'null'); } catch (e) { rec = null; }
            if (!rec || !rec.hash || !rec.salt) return null;
            const hash = await hashPassword(password, rec.salt);
            if (hash !== rec.hash) return null;
            return { phone: rec.phone, name: rec.name, activity: rec.activity, expiryDate: rec.expiry, offline: true };
        }
        function getCachedCredential(phone) {
            try { return JSON.parse(rawGet(authKey(phone)) || 'null'); } catch (e) { return null; }
        }
        function forgetCredential(phone) { rawDel(authKey(phone)); }

        return {
            setProfile, getProfile, currentPhone, init,
            getItem, setItem, removeItem, getJSON, setJSON,
            getOutbox, queueRequest, flushOutbox,
            exportBackup, importBackup,
            getSession, setSession, clearSession, cacheCredential, verifyOffline, getCachedCredential, forgetCredential,
            _rawGet: rawGet, _rawSet: rawSet, _rawDel: rawDel, _pfx: pfx
        };
    }

    return { create: createStore, createStore: createStore, sanitizeProfile: sanitizeProfile, hashPassword: hashPassword };
});
