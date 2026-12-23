'use strict';

(function () {
    const api = window.JSControl;
    const $ = (id) => document.getElementById(id);
    const loginView = $('login-view');
    const statusView = $('status-view');
    const loginForm = $('login-form');
    const phoneInput = $('login-phone');
    const passInput = $('login-pass');
    const loginBtn = $('login-btn');
    const loginError = $('login-error');
    const expiredWarn = $('expired-warn');
    const lastCmdEl = $('last-cmd');
    const updateBtn = $('update-btn');
    const logoutBtn = $('logout-btn');
    const btPort = $('bt-port');
    const btRefresh = $('bt-refresh');

    const CHANNELS = ['internet', 'lan', 'bluetooth', 'auto'];
    const SOURCE_LABEL = { internet: '🌐', lan: '🏠', bluetooth: '🔵' };

    let state = null;
    let lastNotice = '';
    let lastSentHeight = 0;
    let loginBusy = false;
    let logoutArmed = false;
    let logoutTimer = null;
    let lastCommandKey = '';
    let loginViewShown = false;
    let portsSignature = '';

    if (!api) {
        // Opened outside Electron (preview): show a hint instead of crashing.
        document.body.innerHTML = '<div style="color:#fff;padding:20px;font-family:Tahoma">افتح التطبيق من Just Scan Control</div>';
        return;
    }

    function setText(el, text) { if (el && el.textContent !== String(text)) el.textContent = String(text); }
    function showError(text) {
        if (!loginError) return;
        if (text) { loginError.textContent = text; loginError.hidden = false; }
        else { loginError.hidden = true; loginError.textContent = ''; }
    }
    function formatDate(expiry) {
        const s = String(expiry == null ? '' : expiry).trim();
        if (!s) return '';
        const ts = /^\d+$/.test(s) ? parseInt(s, 10) : Date.parse(s);
        if (!Number.isFinite(ts) || ts <= 0) return '';
        try { return new Date(ts).toLocaleDateString('ar-EG', { year: 'numeric', month: 'short', day: 'numeric' }); }
        catch (e) { return new Date(ts).toLocaleDateString(); }
    }
    function timeAgo(ts) {
        const s = Math.max(0, Math.floor((Date.now() - (Number(ts) || 0)) / 1000));
        if (s < 5) return 'الآن';
        if (s < 60) return 'منذ ' + s + ' ثانية';
        const m = Math.floor(s / 60);
        if (m < 60) return 'منذ ' + m + ' دقيقة';
        const h = Math.floor(m / 60);
        if (h < 24) return 'منذ ' + h + ' ساعة';
        return 'منذ ' + Math.floor(h / 24) + ' يوم';
    }
    function scheduleResize() {
        requestAnimationFrame(() => {
            const app = $('app');
            if (!app) return;
            const h = Math.ceil(app.getBoundingClientRect().height + 20);
            if (Math.abs(h - lastSentHeight) < 1) return;
            lastSentHeight = h;
            api.resize(h).catch(() => {});
        });
    }

    function renderLoginNotice(s) {
        if (s && s.notice && s.notice !== lastNotice) {
            lastNotice = s.notice;
            showError(s.notice);
        } else if (!s || !s.notice) {
            lastNotice = '';
        }
    }

    function renderLogin(s) {
        document.getElementById('app').dataset.view = 'login';
        loginView.hidden = false;
        statusView.hidden = true;
        renderLoginNotice(s);
        if (!loginViewShown) {
            loginViewShown = true;
            setTimeout(() => { try { (phoneInput.value ? passInput : phoneInput).focus(); } catch (e) { /* ignore */ } }, 80);
        }
        if (!loginBusy) { loginBtn.disabled = false; setText(loginBtn, 'دخول وربط الكمبيوتر'); }
        loginBtn.classList.remove('success');
    }

    function renderStatus(s) {
        document.getElementById('app').dataset.view = 'status';
        loginView.hidden = true;
        statusView.hidden = false;
        loginViewShown = false;
        renderLoginNotice(s);
        const c = s.channels || {};
        const acc = s.account || {};

        const hero = $('status-hero');
        hero.classList.toggle('online', !!s.online);
        hero.classList.toggle('offline', !s.online);
        setText($('status-text'), s.statusText || (s.online ? 'متصل' : 'غير متصل'));
        setText($('status-sub'), s.statusSub || '');
        setText($('online-label'), s.online ? 'ONLINE' : 'OFFLINE');
        setText($('ver-label'), s.version ? 'v' + s.version : '');

        setText($('acc-name'), acc.name || 'حساب Just Scan');
        setText($('acc-phone'), acc.phone || '');
        const expText = formatDate(acc.expiry);
        const pill = $('acc-expiry');
        setText(pill, expText ? ('ينتهي: ' + expText) : 'بدون تاريخ انتهاء');
        pill.classList.toggle('expired', !!acc.expired);
        expiredWarn.hidden = !acc.expired;

        CHANNELS.forEach(name => {
            const ch = c[name] || {};
            const input = document.getElementById('ch-' + name);
            if (input && input.checked !== !!ch.enabled) input.checked = !!ch.enabled;
            const row = document.querySelector('.channel[data-ch="' + name + '"]');
            if (row) {
                row.classList.toggle('is-on', !!ch.enabled);
                row.classList.toggle('is-off', !ch.enabled);
            }
            setText($('ch-' + name + '-detail'), ch.detail || '');
        });

        // LAN addresses
        const lan = c.lan || {};
        const lanBox = $('lan-urls');
        const urls = Array.isArray(lan.urls) ? lan.urls : [];
        if (lan.enabled && lan.running && urls.length) {
            lanBox.hidden = false;
            setText(lanBox, 'عنوان الجسر: ' + urls.slice(0, 2).join('  •  '));
        } else {
            lanBox.hidden = true;
        }

        // Bluetooth port picker
        const bt = c.bluetooth || {};
        const btControls = $('bt-controls');
        const supported = !!bt.supported;
        btControls.hidden = false;
        btPort.disabled = !supported || !bt.enabled;
        btRefresh.disabled = !supported;
        const ports = Array.isArray(bt.ports) ? bt.ports.slice() : [];
        if (bt.port && !ports.some(p => p.path === bt.port)) ports.unshift({ path: bt.port, bluetooth: false, missing: true });
        const sig = JSON.stringify([ports.map(p => [p.path, !!p.bluetooth, !!p.missing]), bt.port || '', supported, !!bt.enabled]);
        if (sig !== portsSignature) {
            portsSignature = sig;
            btPort.textContent = '';
            const autoOpt = document.createElement('option');
            autoOpt.value = '';
            autoOpt.textContent = supported ? '— اختيار تلقائي / بدون —' : '— مكتبة serialport غير متاحة —';
            btPort.appendChild(autoOpt);
            ports.forEach(p => {
                const opt = document.createElement('option');
                opt.value = p.path;
                const extra = p.missing ? ' (غير متاح)' : (p.bluetooth ? ' — Bluetooth' : (p.friendlyName ? ' — ' + p.friendlyName : ''));
                opt.textContent = p.path + extra;
                btPort.appendChild(opt);
            });
            btPort.value = bt.port || '';
        }
        if (!supported) {
            // keep a single disabled placeholder
            btPort.textContent = '';
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = '— مكتبة serialport غير متاحة —';
            btPort.appendChild(opt);
            portsSignature = '';
        }

        // Auto-discovered peers
        const auto = c.auto || {};
        const peerBox = $('auto-peer');
        const peers = Array.isArray(auto.discovered) ? auto.discovered : [];
        if (auto.enabled && peers.length) {
            peerBox.hidden = false;
            setText(peerBox, 'جسور أخرى على الشبكة: ' + peers.map(p => p.name + (p.urls && p.urls.length ? ' (' + p.urls[0] + ')' : '')).join(' ، '));
        } else {
            peerBox.hidden = true;
        }

        // Last command
        const lc = s.lastCommand || {};
        lastCommandKey = JSON.stringify([lc.message, lc.source, lc.at, lc.count]);
        renderLastCommand();

        // Auto-launch
        const autoInput = $('autostart');
        if (autoInput && autoInput.checked !== !!s.autoLaunch) autoInput.checked = !!s.autoLaunch;

        // Update button
        const upd = s.update || { state: 'idle' };
        if (upd.state === 'downloaded') {
            updateBtn.hidden = false; updateBtn.disabled = false;
            setText(updateBtn, '⬇️ تثبيت التحديث ' + (upd.version ? 'v' + upd.version : '') + ' وإعادة التشغيل');
        } else if (upd.state === 'downloading') {
            updateBtn.hidden = false; updateBtn.disabled = true;
            setText(updateBtn, '⬇️ جاري تحميل التحديث... ' + (upd.percent != null ? upd.percent + '%' : ''));
        } else if (upd.state === 'available') {
            updateBtn.hidden = false; updateBtn.disabled = true;
            setText(updateBtn, '⬇️ يوجد تحديث — جاري التحميل في الخلفية...');
        } else {
            updateBtn.hidden = true; updateBtn.disabled = false;
        }
    }

    function renderLastCommand() {
        if (!state) return;
        const lc = state.lastCommand || {};
        if (!lc.message || !lc.at) {
            setText(lastCmdEl, 'لم يصل أي أمر بعد');
            return;
        }
        const icon = SOURCE_LABEL[lc.source] || '⌨️';
        const shortMsg = lc.message.length > 26 ? lc.message.slice(0, 25) + '…' : lc.message;
        lastCmdEl.textContent = '';
        const iconSpan = document.createElement('span');
        iconSpan.textContent = icon + ' ';
        const cmdSpan = document.createElement('span');
        cmdSpan.className = 'cmd-text';
        cmdSpan.textContent = shortMsg;
        const timeSpan = document.createElement('span');
        timeSpan.textContent = ' — ' + timeAgo(lc.at) + ' (' + (lc.count || 1) + ')';
        lastCmdEl.appendChild(iconSpan);
        lastCmdEl.appendChild(cmdSpan);
        lastCmdEl.appendChild(timeSpan);
    }

    function applyState(next) {
        if (!next || typeof next !== 'object') return;
        state = next;
        if (state.signedIn) {
            if (logoutArmed) resetLogout();
            renderStatus(state);
        } else {
            if (logoutArmed) resetLogout();
            renderLogin(state);
        }
        scheduleResize();
    }

    function resetLogout() {
        logoutArmed = false;
        if (logoutTimer) { clearTimeout(logoutTimer); logoutTimer = null; }
        logoutBtn.classList.remove('armed');
        setText(logoutBtn, 'تسجيل الخروج');
    }

    // ---------- Sign in interactions ----------
    loginForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (loginBusy) return;
        const phone = phoneInput.value.trim();
        const pass = passInput.value;
        if (!phone || !pass.trim()) { showError('اكتب رقم الموبايل وكلمة المرور.'); return; }
        loginBusy = true;
        showError('');
        loginBtn.disabled = true;
        setText(loginBtn, 'جاري التحقق من الحساب...');
        let res = null;
        try { res = await api.login(phone, pass.trim()); }
        catch (e) { res = { ok: false, message: 'تعذر تسجيل الدخول — حاول تاني.' }; }
        loginBusy = false;
        if (res && res.ok) {
            lastNotice = '';
            passInput.value = '';
            loginBtn.classList.add('success');
            setText(loginBtn, '✓ تم الربط — جاري التشغيل في الخلفية');
            // main hides the window and pushes the signed-in state
        } else {
            showError((res && res.message) || 'تعذر تسجيل الدخول — حاول تاني.');
            loginBtn.disabled = false;
            setText(loginBtn, 'دخول وربط الكمبيوتر');
            try { passInput.focus(); passInput.select(); } catch (e) { /* ignore */ }
        }
        scheduleResize();
    });

    $('toggle-pass').addEventListener('click', () => {
        const show = passInput.type === 'password';
        passInput.type = show ? 'text' : 'password';
        $('toggle-pass').textContent = show ? '🙈' : '👁';
        try { passInput.focus(); } catch (e) { /* ignore */ }
    });

    $('login-close').addEventListener('click', () => { api.closeWindow(); });
    $('popup-close').addEventListener('click', () => { api.closeWindow(); });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            if (event.target && event.target.tagName === 'SELECT') return;
            api.closeWindow();
        }
    });

    // ---------- Status popup interactions ----------
    CHANNELS.forEach(name => {
        const input = document.getElementById('ch-' + name);
        if (!input) return;
        input.addEventListener('change', async () => {
            try {
                const next = await api.setChannel(name, input.checked);
                if (next) applyState(next);
            } catch (e) { /* ignore */ }
        });
    });

    $('refresh-btn').addEventListener('click', async () => {
        const btn = $('refresh-btn');
        btn.classList.add('spinning');
        try { const next = await api.reconnect(); if (next) applyState(next); } catch (e) { /* ignore */ }
        setTimeout(() => btn.classList.remove('spinning'), 900);
    });

    btRefresh.addEventListener('click', async () => {
        btRefresh.classList.add('spinning');
        try { const next = await api.listPorts(); if (next) applyState(next); } catch (e) { /* ignore */ }
        setTimeout(() => btRefresh.classList.remove('spinning'), 700);
    });

    btPort.addEventListener('change', async () => {
        const value = btPort.value;
        try { const next = await api.setBluetoothPort(value); if (next) applyState(next); } catch (e) { /* ignore */ }
    });

    $('autostart').addEventListener('change', async (event) => {
        try { await api.setAutoLaunch(!!event.target.checked); } catch (e) { /* ignore */ }
    });

    updateBtn.addEventListener('click', async () => {
        updateBtn.disabled = true;
        try { await api.installUpdate(); } catch (e) { /* ignore */ }
    });

    logoutBtn.addEventListener('click', async () => {
        if (!logoutArmed) {
            logoutArmed = true;
            logoutBtn.classList.add('armed');
            setText(logoutBtn, 'اضغط مرة تانية لتأكيد تسجيل الخروج');
            logoutTimer = setTimeout(resetLogout, 3500);
            return;
        }
        resetLogout();
        try { await api.logout(); } catch (e) { /* ignore */ }
    });

    setInterval(() => {
        if (!state || !state.signedIn) return;
        const lc = state.lastCommand || {};
        const key = JSON.stringify([lc.message, lc.source, lc.at, lc.count]);
        if (key === lastCommandKey) renderLastCommand();
    }, 1000);

    api.onState(applyState);
    api.getState().then((s) => {
        if (s) {
            // First paint: when signed out, don't auto-focus until window is shown; harmless otherwise.
            applyState(s);
        }
    }).catch(() => {});
})();
