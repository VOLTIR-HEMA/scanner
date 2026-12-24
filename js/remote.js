/*
 * Just Scan - remote desktop client (mobile web app).
 *
 * Transport: Firebase RTDB REST streaming (read screen frames from /desktop/<phone>/screen.json)
 * and REST PATCH writes (viewer heartbeat + mouse actions under /desktop/<phone>/remote/...).
 * Also provides zoom/pan view math and a touch gesture recognizer:
 *   one finger drag -> mouse move, single tap -> left click, double tap -> double click,
 *   two-finger tap -> right click, two-finger drag/pinch -> pan/zoom the view.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.JSTRemote = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const DEFAULT_ROOT = 'https://just-scan-19ce1-default-rtdb.firebaseio.com';
    const DEFAULT_WIDTH = 1088;
    const DEFAULT_FPS = 8;
    const DEFAULT_QUALITY = 68;
    const MIN_ZOOM = 1;
    const MAX_ZOOM = 4;
    const HEARTBEAT_MS = 5000;
    const STALE_MS = 4500;
    const POLL_MS = 850;
    const MOVE_THROTTLE_MS = 20;
    const SINGLE_DELAY_MS = 160;
    const DOUBLE_WINDOW_MS = 320;
    const INPUT_TIMEOUT_MS = 1500;
    const TAP_MAX_MS = 450;
    const TAP_MAX_MOVE = 12;
    const DOUBLE_MAX_DIST = 38;
    const TWO_TAP_MAX_MS = 520;
    const TWO_TAP_RELEASE_MS = 280;
    const TWO_MOVE_THRESHOLD = 10;

    const STATUS_TEXT = {
        idle: 'الشاشة غير مفعّلة',
        connecting: 'جاري الاتصال بالشاشة...',
        waiting: 'بانتظار بث الشاشة من الكمبيوتر...',
        live: 'مباشر',
        stale: 'انقطع البث — تأكد من تشغيل تطبيق الكمبيوتر',
        reconnecting: 'إعادة الاتصال بالشاشة...',
        error: 'تعذر الاتصال بالشاشة'
    };

    function cleanRoot(root) { return String(root || DEFAULT_ROOT).trim().replace(/\/+$/, ''); }
    function enc(segment) { return encodeURIComponent(String(segment)); }
    function remoteRootUrl(rootUrl, phone) { return cleanRoot(rootUrl) + '/desktop/' + enc(phone) + '/remote.json'; }
    function remoteRequestUrl(rootUrl, phone) { return cleanRoot(rootUrl) + '/desktop/' + enc(phone) + '/remote/request.json'; }
    function remoteInputUrl(rootUrl, phone) { return cleanRoot(rootUrl) + '/desktop/' + enc(phone) + '/remote/input.json'; }
    function screenUrl(rootUrl, phone) { return cleanRoot(rootUrl) + '/desktop/' + enc(phone) + '/screen.json'; }

    function clampNum(v, lo, hi, def) {
        const n = Number(v);
        if (!Number.isFinite(n)) return def;
        return Math.max(lo, Math.min(hi, n));
    }

    // ---------------- View math (zoom + pan) ----------------

    function clampView(view, width, height, maxZoom) {
        view = view || {};
        const w = Math.max(0, Number(width) || 0);
        const h = Math.max(0, Number(height) || 0);
        const maxZ = Number(maxZoom) > 1 ? Number(maxZoom) : MAX_ZOOM;
        let zoom = clampNum(view.zoom, MIN_ZOOM, maxZ, MIN_ZOOM);
        let panX = Number.isFinite(Number(view.panX)) ? Number(view.panX) : 0;
        let panY = Number.isFinite(Number(view.panY)) ? Number(view.panY) : 0;
        if (zoom <= 1.0001) {
            zoom = 1; panX = 0; panY = 0;
        } else if (w > 0 && h > 0) {
            panX = Math.max(w - w * zoom, Math.min(0, panX));
            panY = Math.max(h - h * zoom, Math.min(0, panY));
        } else {
            panX = 0; panY = 0;
        }
        return { zoom, panX, panY };
    }

    /** Zoom keeping the viewport point (fx, fy in px from viewport top-left) fixed under the fingers. */
    function zoomViewAt(view, targetZoom, fx, fy, width, height, maxZoom) {
        const w = Math.max(0, Number(width) || 0);
        const h = Math.max(0, Number(height) || 0);
        const cur = clampView(view, w, h, maxZoom);
        const z = clampNum(targetZoom, MIN_ZOOM, Number(maxZoom) > 1 ? Number(maxZoom) : MAX_ZOOM, MIN_ZOOM);
        const ratio = z / cur.zoom;
        const x = clampNum(fx, 0, w || Number(fx) || 0, 0);
        const y = clampNum(fy, 0, h || Number(fy) || 0, 0);
        return clampView({ zoom: z, panX: x - (x - cur.panX) * ratio, panY: y - (y - cur.panY) * ratio }, w, h, maxZoom);
    }

    /** Map a client (screen) point to normalized 0..1 screen coordinates through the current zoom/pan view. */
    function mapPointToScreen(clientX, clientY, bounds, view) {
        const b = bounds || {};
        const w = Number(b.width) || 0;
        const h = Number(b.height) || 0;
        if (!w || !h) return { u: 0, v: 0, inside: false };
        const x = Number(clientX) - (Number(b.left) || 0);
        const y = Number(clientY) - (Number(b.top) || 0);
        const inside = x >= 0 && x <= w && y >= 0 && y <= h;
        const vw = clampView(view, w, h);
        const u = (x - vw.panX) / (w * vw.zoom);
        const v = (y - vw.panY) / (h * vw.zoom);
        return { u: Math.max(0, Math.min(1, u)), v: Math.max(0, Math.min(1, v)), inside };
    }

    // ---------------- SSE parsing (Firebase REST streaming) ----------------

    function parseSseChunk(buffer) {
        const text = String(buffer == null ? '' : buffer);
        const events = [];
        let rest = text;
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

    // ---------------- Remote desktop client ----------------

    function newSid(nowFn) {
        return 's' + (nowFn ? nowFn() : Date.now()).toString(36) + Math.random().toString(36).slice(2, 8);
    }

    function createClient(options) {
        options = options || {};
        const rootUrl = cleanRoot(options.rootUrl || DEFAULT_ROOT);
        const getPhone = options.getPhone || (() => null);
        const fetchImpl = options.fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
        const ESImpl = options.EventSourceImpl !== undefined ? options.EventSourceImpl : (typeof EventSource !== 'undefined' ? EventSource : null);
        const now = options.now || (() => Date.now());
        const onFrame = typeof options.onFrame === 'function' ? options.onFrame : function () {};
        const onStatus = typeof options.onStatus === 'function' ? options.onStatus : function () {};
        const onClear = typeof options.onClear === 'function' ? options.onClear : function () {};
        const heartbeatMs = Number(options.heartbeatMs) || HEARTBEAT_MS;
        const staleMs = Number(options.staleMs) || STALE_MS;
        const width = Number(options.width) || DEFAULT_WIDTH;
        const fps = Number(options.fps) || DEFAULT_FPS;
        const quality = Number(options.quality) || DEFAULT_QUALITY;

        let viewing = false;
        let viewingPhone = '';
        let es = null;
        let streamGen = 0;
        let heartbeatTimer = null;
        let staleTimer = null;
        let pollTimer = null;
        let pollBusy = false;
        let seq = 0;
        let sessionId = newSid(now);
        let lastFrameAt = 0;
        let lastFrameTs = 0;
        let inputQueue = [];
        let inputInFlight = false;
        let inputToken = 0;
        let statusState = 'idle';
        let statusDetail = '';

        function emitStatus() {
            try {
                onStatus({
                    state: statusState,
                    text: STATUS_TEXT[statusState] || statusState,
                    detail: statusDetail || '',
                    text2: '',
                    lastFrameAt
                });
            } catch (e) { /* ignore */ }
        }
        function setStatus(next, detail) {
            statusState = next;
            statusDetail = detail == null ? '' : String(detail);
            emitStatus();
        }
        function clearStaleTimer() { if (staleTimer !== null) { clearTimeout(staleTimer); staleTimer = null; } }
        function armStaleTimer() {
            clearStaleTimer();
            staleTimer = setTimeout(() => {
                staleTimer = null;
                if (!viewing || !lastFrameAt) return;
                if (now() - lastFrameAt >= staleMs) {
                    lastFrameAt = 0;
                    try { onClear(); } catch (e) { /* ignore */ }
                    setStatus('stale');
                }
            }, staleMs + 40);
        }
        function handlePayload(raw) {
            if (!viewing) return;
            let payload;
            try { payload = JSON.parse(String(raw)); } catch (e) { return; }
            if (!payload || typeof payload !== 'object') return;
            const data = payload.data;
            if (data == null) {
                lastFrameAt = 0;
                clearStaleTimer();
                try { onClear(); } catch (e) { /* ignore */ }
                if (statusState !== 'waiting') setStatus('waiting');
                return;
            }
            if (typeof data !== 'object' || typeof data.jpg !== 'string' || !/^data:image\//i.test(data.jpg)) return;
            const ts = Number(data.ts) || 0;
            // Frames are uploaded in parallel; drop any older frame that arrives after a newer one.
            if (ts && lastFrameTs && ts < lastFrameTs) return;
            if (ts > lastFrameTs) lastFrameTs = ts;
            let cursor = null;
            if (data.cursor && typeof data.cursor === 'object') {
                const cu = Number(data.cursor.u), cv = Number(data.cursor.v);
                if (Number.isFinite(cu) && Number.isFinite(cv)) {
                    cursor = { u: Math.max(0, Math.min(1, cu)), v: Math.max(0, Math.min(1, cv)) };
                }
            }
            const frame = {
                v: Number(data.v) || 1,
                ts,
                w: Number(data.w) || 0,
                h: Number(data.h) || 0,
                sw: Number(data.sw) || 0,
                sh: Number(data.sh) || 0,
                cursor,
                jpg: data.jpg
            };
            lastFrameAt = now();
            setStatus('live');
            armStaleTimer();
            try { onFrame(frame); } catch (e) { /* ignore */ }
        }
        function closeStream() {
            streamGen++;
            if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
            if (es) {
                try { if (typeof es.close === 'function') es.close(); } catch (e) { /* ignore */ }
                es = null;
            }
        }
        function startPolling(phone) {
            const gen = streamGen;
            pollTimer = setInterval(async () => {
                if (!viewing || gen !== streamGen || pollBusy) return;
                pollBusy = true;
                try {
                    const res = await fetchImpl(screenUrl(rootUrl, phone) + '?t=' + now(), { cache: 'no-store' });
                    if (!res || res.ok === false) return;
                    const data = await res.json();
                    if (gen !== streamGen) return;
                    handlePayload(JSON.stringify({ path: '/', data: data || null }));
                } catch (e) { /* try again on next tick */ }
                finally { pollBusy = false; }
            }, POLL_MS);
        }
        function openStream(phone) {
            closeStream();
            const gen = streamGen;
            const ES = ESImpl || (typeof EventSource !== 'undefined' ? EventSource : null);
            if (typeof ES !== 'function') {
                setStatus('connecting');
                startPolling(phone);
                return;
            }
            setStatus('connecting');
            let source;
            try { source = new ES(screenUrl(rootUrl, phone) + '?t=' + now()); }
            catch (e) { setStatus('error', e && e.message); return; }
            es = source;
            const onEvent = (ev) => { if (gen !== streamGen || !viewing) return; handlePayload(ev && ev.data); };
            if (typeof source.addEventListener === 'function') {
                source.addEventListener('put', onEvent);
                source.addEventListener('patch', onEvent);
                source.addEventListener('message', onEvent);
            } else {
                source.onmessage = onEvent;
            }
            source.onopen = () => {
                if (gen !== streamGen || !viewing) return;
                if (statusState !== 'live') setStatus('waiting');
            };
            source.onerror = () => {
                if (gen !== streamGen || !viewing) return;
                if (statusState !== 'reconnecting') setStatus('reconnecting');
            };
        }
        function sendRequest(on) {
            const phone = getPhone();
            if (!phone || !fetchImpl) return;
            const body = JSON.stringify({ on: !!on, ts: now(), w: width, fps, q: quality, sid: sessionId });
            try {
                const p = fetchImpl(remoteRequestUrl(rootUrl, phone), {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body,
                    cache: 'no-store',
                    keepalive: true
                });
                if (p && typeof p.catch === 'function') p.catch(() => {});
            } catch (e) { /* ignore */ }
        }
        // Input transport: one PATCH in flight at a time; drag moves coalesce to the newest position
        // and clicks are never dropped. This keeps the PC queue short over slow mobile links so a tap
        // is not stuck behind dozens of stale move requests.
        function pumpInput() {
            if (inputInFlight || !viewing || !inputQueue.length) return;
            const phone = getPhone();
            if (!phone || !fetchImpl) { inputQueue = []; return; }
            const item = inputQueue.shift();
            seq++;
            const body = JSON.stringify({
                sid: sessionId, seq, t: item.t, u: item.u, v: item.v, ts: now()
            });
            inputInFlight = true;
            const token = inputToken;
            let released = false;
            let timeout = null;
            const release = () => {
                if (released) return;
                released = true;
                if (timeout !== null) { clearTimeout(timeout); timeout = null; }
                if (token !== inputToken) return;
                inputInFlight = false;
                pumpInput();
            };
            let p;
            try {
                p = fetchImpl(remoteInputUrl(rootUrl, phone), {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body,
                    cache: 'no-store',
                    keepalive: true
                });
            } catch (e) { p = null; }
            if (p && typeof p.then === 'function') {
                p.then(release, release);
                timeout = setTimeout(release, INPUT_TIMEOUT_MS);
            } else {
                release();
            }
        }
        function sendInput(t, u, v) {
            if (!viewing) return false;
            const phone = getPhone();
            if (!phone || !fetchImpl) return false;
            const uu = Number(u), vv = Number(v);
            if (!Number.isFinite(uu) || !Number.isFinite(vv)) return false;
            const kind = (t === 'move' || t === 'double' || t === 'right') ? t : 'left';
            const item = {
                t: kind,
                u: Math.round(Math.max(0, Math.min(1, uu)) * 10000) / 10000,
                v: Math.round(Math.max(0, Math.min(1, vv)) * 10000) / 10000
            };
            if (kind === 'move') {
                const last = inputQueue[inputQueue.length - 1];
                if (last && last.t === 'move') inputQueue[inputQueue.length - 1] = item;
                else inputQueue.push(item);
            } else {
                // A click carries its own coordinates, so queued moves right before it are redundant.
                while (inputQueue.length && inputQueue[inputQueue.length - 1].t === 'move') inputQueue.pop();
                inputQueue.push(item);
            }
            if (inputQueue.length > 24) inputQueue = inputQueue.slice(-24);
            pumpInput();
            return true;
        }
        function startViewing() {
            const phone = getPhone();
            if (!phone || viewing) return false;
            viewing = true;
            viewingPhone = phone;
            sessionId = newSid(now);
            seq = 0;
            inputToken++;
            inputQueue = [];
            inputInFlight = false;
            lastFrameAt = 0;
            lastFrameTs = 0;
            openStream(phone);
            sendRequest(true);
            if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
            heartbeatTimer = setInterval(() => { if (viewing) sendRequest(true); }, heartbeatMs);
            return true;
        }
        function stopViewing() {
            if (!viewing) return false;
            viewing = false;
            viewingPhone = '';
            inputToken++;
            inputQueue = [];
            inputInFlight = false;
            if (heartbeatTimer !== null) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
            clearStaleTimer();
            closeStream();
            sendRequest(false);
            lastFrameAt = 0;
            lastFrameTs = 0;
            try { onClear(); } catch (e) { /* ignore */ }
            setStatus('idle');
            return true;
        }
        function destroy() {
            stopViewing();
        }
        return {
            startViewing, stopViewing, destroy,
            isViewing() { return viewing; },
            getPhone() { return viewingPhone; },
            getStatus() { return { state: statusState, text: STATUS_TEXT[statusState] || statusState, detail: statusDetail, lastFrameAt }; },
            sendMove(u, v) { return sendInput('move', u, v); },
            sendClick(u, v, kind) {
                const k = (kind === 'double' || kind === 'right') ? kind : 'left';
                return sendInput(k, u, v);
            }
        };
    }

    // ---------------- Touch gesture recognizer ----------------

    function createGestureMachine(options) {
        options = options || {};
        const now = options.now || (() => Date.now());
        const setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
        const clearTimer = options.clearTimer || ((id) => clearTimeout(id));
        const mapPoint = options.mapPoint || (() => ({ u: 0, v: 0, inside: false }));
        const getBounds = options.getBounds || (() => ({ left: 0, top: 0, width: 0, height: 0 }));
        const getView = options.getView || (() => ({ zoom: 1, panX: 0, panY: 0 }));
        const setView = options.setView || function () {};
        const onMove = options.onMove || function () {};
        const onClick = options.onClick || function () {};

        const pointers = new Map();
        let mode = 'idle';
        let gestureStartT = 0;
        let multiMoved = false;
        let multiTapPossible = false;
        let multiFirstUpAt = 0;
        let multiTapPoint = null;
        let pinch = null;
        let lastTap = null; // { t, x, y, u, v, clickSent, deferred }
        let pendingSingleTimer = null;
        let moveTimer = null;
        let pendingMove = null;
        let lastMoveSentAt = -1e9;

        function cancelSingleTimer() {
            if (pendingSingleTimer !== null) { clearTimer(pendingSingleTimer); pendingSingleTimer = null; }
        }
        function cancelMoveTimer() {
            if (moveTimer !== null) { clearTimer(moveTimer); moveTimer = null; }
            pendingMove = null;
        }
        function sendMoveNow(x, y) {
            const m = mapPoint(x, y);
            lastMoveSentAt = now();
            onMove(m.u, m.v);
        }
        function queueMove(x, y, immediate) {
            const t = now();
            if (immediate || t - lastMoveSentAt >= MOVE_THROTTLE_MS) {
                cancelMoveTimer();
                sendMoveNow(x, y);
                return;
            }
            pendingMove = { x, y };
            if (moveTimer === null) {
                const wait = Math.max(0, MOVE_THROTTLE_MS - (t - lastMoveSentAt));
                moveTimer = setTimer(() => {
                    moveTimer = null;
                    const p = pendingMove;
                    pendingMove = null;
                    if (p && mode === 'single') sendMoveNow(p.x, p.y);
                }, wait);
            }
        }
        function emitSingle(lt) {
            if (!lt || lt.clickSent) return;
            lt.clickSent = true;
            cancelSingleTimer();
            onClick(lt.u, lt.v, 'left');
        }
        function scheduleSingleFor(lt) {
            cancelSingleTimer();
            pendingSingleTimer = setTimer(() => {
                pendingSingleTimer = null;
                if (!lastTap || lastTap !== lt || lt.clickSent) return;
                if (pointers.size > 0 && mode === 'single') { lt.deferred = true; return; }
                emitSingle(lt);
                if (lastTap === lt) lastTap = null;
            }, SINGLE_DELAY_MS);
        }
        function resetMulti() {
            mode = pointers.size ? 'multi' : 'idle';
            multiMoved = false;
            multiTapPossible = false;
            multiFirstUpAt = 0;
            multiTapPoint = null;
            pinch = null;
        }

        function isNearLastTap(x, y, t) {
            return !!(lastTap && !lastTap.clickSent && (t - lastTap.t) <= DOUBLE_WINDOW_MS && Math.hypot(x - lastTap.x, y - lastTap.y) <= DOUBLE_MAX_DIST);
        }
        function flushDeferredSingle() {
            if (lastTap && !lastTap.clickSent && lastTap.deferred) { emitSingle(lastTap); lastTap = null; }
        }

        function pointerDown(id, x, y) {
            if (pointers.has(id)) return;
            const t = now();
            pointers.set(id, { id, x, y, sx: x, sy: y, t, moved: false });
            if (pointers.size === 1) {
                if (mode !== 'multi') { mode = 'single'; gestureStartT = t; }
                // A second tap starting soon after the first: hold the single click until we know
                // whether this becomes a double tap (or a drag/two-finger gesture).
                if (isNearLastTap(x, y, t)) {
                    cancelSingleTimer();
                    lastTap.deferred = true;
                    lastTap.dbl = true;
                } else if (lastTap && !lastTap.clickSent) {
                    emitSingle(lastTap);
                    lastTap = null;
                }
                const m = mapPoint(x, y);
                if (m.inside) queueMove(x, y, true);
                return;
            }
            if (pointers.size === 2) {
                mode = 'multi';
                multiMoved = false;
                multiTapPossible = true;
                multiFirstUpAt = 0;
                cancelMoveTimer();
                const arr = Array.from(pointers.values());
                const a = arr[0], b = arr[1];
                const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
                const view = getView() || { zoom: 1, panX: 0, panY: 0 };
                const bounds = getBounds() || { left: 0, top: 0, width: 0, height: 0 };
                multiTapPoint = mid;
                pinch = {
                    startDist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
                    startZoom: clampNum(view.zoom, MIN_ZOOM, MAX_ZOOM, MIN_ZOOM),
                    startPanX: Number(view.panX) || 0,
                    startPanY: Number(view.panY) || 0,
                    startMid: mid,
                    bounds: { left: Number(bounds.left) || 0, top: Number(bounds.top) || 0, width: Number(bounds.width) || 0, height: Number(bounds.height) || 0 }
                };
                return;
            }
            if (pointers.size > 2) {
                multiTapPossible = false;
                multiMoved = true;
            }
        }

        function pointerMove(id, x, y) {
            const p = pointers.get(id);
            if (!p) return;
            p.x = x; p.y = y;
            if (Math.hypot(x - p.sx, y - p.sy) > 8) p.moved = true;
            if (mode === 'multi') {
                if (pointers.size >= 2 && pinch) {
                    const arr = Array.from(pointers.values());
                    const a = arr[0], b = arr[1];
                    const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
                    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
                    const midMove = Math.hypot(mid.x - pinch.startMid.x, mid.y - pinch.startMid.y);
                    if (Math.abs(dist - pinch.startDist) > TWO_MOVE_THRESHOLD || midMove > 8) {
                        multiMoved = true;
                        multiTapPossible = false;
                        flushDeferredSingle();
                    }
                    if (multiMoved) {
                        const bd = pinch.bounds;
                        if (bd.width > 0 && bd.height > 0) {
                            const targetZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, pinch.startZoom * (dist / pinch.startDist)));
                            const ix = (pinch.startMid.x - bd.left - pinch.startPanX) / pinch.startZoom;
                            const iy = (pinch.startMid.y - bd.top - pinch.startPanY) / pinch.startZoom;
                            const panX = (mid.x - bd.left) - ix * targetZoom;
                            const panY = (mid.y - bd.top) - iy * targetZoom;
                            setView(clampView({ zoom: targetZoom, panX, panY }, bd.width, bd.height));
                        }
                    }
                }
                return;
            }
            if (mode === 'single' && pointers.size === 1) {
                if (lastTap && lastTap.deferred && !lastTap.clickSent && Math.hypot(x - p.sx, y - p.sy) > 8) flushDeferredSingle();
                queueMove(x, y, false);
            }
        }

        function pointerUp(id, x, y) {
            const p = pointers.get(id);
            if (!p) return;
            p.x = x; p.y = y;
            pointers.delete(id);
            const t = now();
            if (mode === 'multi') {
                if (pointers.size === 0) {
                    if (multiTapPossible && !multiMoved && multiFirstUpAt && (t - multiFirstUpAt) <= TWO_TAP_RELEASE_MS && (t - gestureStartT) <= TWO_TAP_MAX_MS) {
                        const mp = multiTapPoint || { x, y };
                        const mapped = mapPoint(mp.x, mp.y);
                        if (lastTap && !lastTap.clickSent && lastTap.deferred) { emitSingle(lastTap); lastTap = null; }
                        if (mapped.inside) onClick(mapped.u, mapped.v, 'right');
                    }
                    resetMulti();
                } else {
                    multiFirstUpAt = t;
                    if ((t - gestureStartT) > TWO_TAP_MAX_MS || p.moved) multiTapPossible = false;
                    pinch = null;
                }
                return;
            }
            if (mode !== 'single') return;
            const duration = t - p.t;
            const dist = Math.hypot(x - p.sx, y - p.sy);
            const wasTap = !p.moved && dist <= TAP_MAX_MOVE && duration <= TAP_MAX_MS;
            if (pointers.size === 0) mode = 'idle';
            cancelMoveTimer();
            if (wasTap) {
                const mapped = mapPoint(x, y);
                if (!mapped.inside) {
                    if (lastTap && !lastTap.clickSent && lastTap.deferred) { emitSingle(lastTap); lastTap = null; }
                    return;
                }
                if (lastTap && !lastTap.clickSent && (lastTap.dbl || isNearLastTap(x, y, t))) {
                    lastTap.clickSent = true;
                    cancelSingleTimer();
                    lastTap = null;
                    onClick(mapped.u, mapped.v, 'double');
                    return;
                }
                if (lastTap && !lastTap.clickSent) { emitSingle(lastTap); lastTap = null; } else { cancelSingleTimer(); }
                const lt = { t, x, y, u: mapped.u, v: mapped.v, clickSent: false, deferred: false, dbl: false };
                lastTap = lt;
                scheduleSingleFor(lt);
                return;
            }
            // Not a tap (long press or drag): release any held click first, then clear.
            if (lastTap && !lastTap.clickSent) { emitSingle(lastTap); lastTap = null; } else { cancelSingleTimer(); }
        }

        function pointerCancel(id) {
            const p = pointers.get(id);
            if (!p) return;
            pointers.delete(id);
            if (mode === 'multi') {
                multiTapPossible = false;
                pinch = null;
                if (pointers.size === 0) resetMulti();
                return;
            }
            if (mode === 'single') {
                cancelMoveTimer();
                if (pointers.size === 0) {
                    mode = 'idle';
                    if (lastTap && !lastTap.clickSent && lastTap.deferred) { emitSingle(lastTap); lastTap = null; }
                }
            }
        }

        function destroy() {
            cancelSingleTimer();
            cancelMoveTimer();
            pointers.clear();
            mode = 'idle';
            lastTap = null;
            pinch = null;
        }

        return {
            pointerDown, pointerMove, pointerUp, pointerCancel, destroy,
            getState() {
                return {
                    mode, pointers: pointers.size,
                    pendingClick: !!(lastTap && !lastTap.clickSent),
                    zoom: pinch ? pinch.startZoom : undefined
                };
            }
        };
    }

    return {
        DEFAULT_ROOT, DEFAULT_WIDTH, DEFAULT_FPS, DEFAULT_QUALITY,
        MIN_ZOOM, MAX_ZOOM, STATUS_TEXT,
        cleanRoot, remoteRootUrl, remoteRequestUrl, remoteInputUrl, screenUrl,
        parseSseChunk, clampView, zoomViewAt, mapPointToScreen,
        createClient, createGestureMachine
    };
});
