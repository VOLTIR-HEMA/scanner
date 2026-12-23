'use strict';

/*
 * Keyboard wedge for the desktop agent: turns bridge messages into raw key events and
 * types them into the foreground Windows application through a persistent PowerShell helper.
 *
 * Message format (legacy-compatible):
 *   "12345_ent"        -> type "12345" then press Enter
 *   "enter" / "f8" / "esc" / "win" / "start"  -> single key tap
 *   "ctrl+shift+esc", "alt+tab", "win+r"      -> key combination (hold modifiers, tap last key)
 *   anything else      -> literal text (so a barcode like "A+B" is typed as text)
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const KEY_CODES = {
    enter: 0x0D, return: 0x0D, tab: 0x09, esc: 0x1B, escape: 0x1B,
    backspace: 0x08, bksp: 0x08, delete: 0x2E, del: 0x2E, insert: 0x2D, ins: 0x2D,
    space: 0x20, spacebar: 0x20, up: 0x26, down: 0x28, left: 0x25, right: 0x27,
    home: 0x24, end: 0x23, pageup: 0x21, pgup: 0x21, pagedown: 0x22, pgdn: 0x22,
    printscreen: 0x2C, prtsc: 0x2C, prtscreen: 0x2C,
    ctrl: 0x11, control: 0x11, alt: 0x12, option: 0x12, shift: 0x10,
    win: 0x5B, winleft: 0x5B, start: 0x5B, super: 0x5B, meta: 0x5B, cmd: 0x5B, command: 0x5B,
    winright: 0x5C, capslock: 0x14, caps: 0x14, numlock: 0x90, scrolllock: 0x91,
    pause: 0x13, apps: 0x5D, menu: 0x5D, escapekey: 0x1B,
    volumeup: 0xAF, volumedown: 0xAE, volumemute: 0xAD, playpause: 0xB3,
    nexttrack: 0xB0, previoustrack: 0xB1, stop: 0xB2
};
for (let i = 1; i <= 24; i++) KEY_CODES['f' + i] = 0x6F + i;
const MODIFIERS = new Set(['ctrl', 'control', 'alt', 'option', 'shift', 'win', 'winleft', 'winright', 'start', 'super', 'meta', 'cmd', 'command']);

function keyCodeForToken(token) {
    const t = String(token == null ? '' : token).trim();
    if (!t) return null;
    const lower = t.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(KEY_CODES, lower)) {
        // Single letters/digits in KEY_CODES only exist as letter/digit names below; named keys are always multi-char.
        if (!/^[a-z0-9]$/.test(lower)) return KEY_CODES[lower];
    }
    if (/^[a-z]$/i.test(t)) return t.toUpperCase().charCodeAt(0);
    if (/^[0-9]$/.test(t)) return 0x30 + Number(t);
    return null;
}

/** Convert a bridge message into abstract steps: [{t:'text', text}] / [{t:'keys', keys:[vk,...]}]. */
function parseKeyboardSteps(message) {
    const raw = String(message == null ? '' : message);
    if (!raw) return [];
    if (/_ent$/.test(raw)) {
        const text = raw.slice(0, -4);
        const steps = [];
        if (text) steps.push({ t: 'text', text });
        steps.push({ t: 'keys', keys: [KEY_CODES.enter] });
        return steps;
    }
    const lower = raw.trim().toLowerCase();
    if (!lower) return [];
    if (Object.prototype.hasOwnProperty.call(KEY_CODES, lower) && !/^[a-z0-9]$/.test(lower)) {
        return [{ t: 'keys', keys: [KEY_CODES[lower]] }];
    }
    if (raw.indexOf('+') > 0) {
        const tokens = raw.split('+').map(s => s.trim()).filter(Boolean);
        if (tokens.length >= 2 && tokens.some(t => MODIFIERS.has(t.toLowerCase()))) {
            const codes = tokens.map(keyCodeForToken);
            if (codes.every(c => c !== null)) return [{ t: 'keys', keys: codes }];
        }
    }
    return [{ t: 'text', text: raw }];
}

/** Encode steps into the line protocol understood by bridge/keyboard-helper.ps1. */
function encodeKeyboardSteps(steps) {
    const lines = [];
    (steps || []).forEach(step => {
        if (!step) return;
        if (step.t === 'text' && step.text) {
            lines.push('T ' + Buffer.from(String(step.text), 'utf8').toString('base64'));
        } else if (step.t === 'keys' && Array.isArray(step.keys) && step.keys.length) {
            lines.push('K ' + step.keys.map(n => Number(n) | 0).join(','));
        }
    });
    return lines;
}

function encodeKeyboardMessage(message) {
    return encodeKeyboardSteps(parseKeyboardSteps(message));
}

/**
 * Persistent keyboard sink. On Windows it warms up a hidden PowerShell process that compiles
 * the SendInput helper once and then accepts lines on stdin. Other platforms are no-ops.
 */
function createKeyboardSink(options) {
    options = options || {};
    const platform = options.platform || process.platform;
    const logger = typeof options.logger === 'function' ? options.logger : function () {};
    const spawnImpl = options.spawnImpl || spawn;
    const userDataDir = options.userDataDir || null;
    const sourcePath = options.helperSourcePath || path.join(__dirname, 'keyboard-helper.ps1');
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
            const dest = path.join(userDataDir, 'keyboard-helper.ps1');
            const src = fs.readFileSync(sourcePath, 'utf8');
            let old = '';
            try { old = fs.readFileSync(dest, 'utf8'); } catch (e) { old = ''; }
            if (old !== src) fs.writeFileSync(dest, '\ufeff' + src, 'utf8');
            helperFile = dest;
        } catch (e) {
            logger('keyboard helper copy failed:', e && e.message);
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
            logger('keyboard helper spawn failed:', e && e.message);
            return null;
        }
        child = proc; ready = false;
        let out = '';
        if (proc.stdout) proc.stdout.on('data', (d) => {
            out += String(d);
            if (out.length > 2000) out = out.slice(-2000);
            if (!ready && out.indexOf('READY') >= 0) { ready = true; }
            out.split(/\r?\n/).forEach(line => { if (line && line.indexOf('ERR ') === 0) logger('keyboard helper:', line); });
        });
        if (proc.stderr) proc.stderr.on('data', (d) => { const t = String(d).trim(); if (t) logger('keyboard helper stderr:', t.slice(0, 300)); });
        if (proc.stdin) proc.stdin.on('error', () => { /* helper died; handled on exit */ });
        proc.on('error', (err) => { logger('keyboard helper error:', err && err.message); });
        proc.on('exit', (code) => {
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
        if (!lines.length) return true;
        for (let attempt = 0; attempt < 2; attempt++) {
            const proc = child && !child.killed ? child : start();
            if (!proc || !proc.stdin || proc.stdin.destroyed) { child = null; continue; }
            try {
                proc.stdin.write(lines.join('\n') + '\n');
                return true;
            } catch (e) {
                logger('keyboard write failed:', e && e.message);
                try { proc.kill(); } catch (err) { /* ignore */ }
                child = null;
            }
        }
        return false;
    }
    function send(message) {
        const lines = encodeKeyboardMessage(message);
        if (!lines.length) return true;
        return writeLines(lines);
    }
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
        warmUp, send, close,
        isReady() { return ready; },
        hasChild() { return !!child; }
    };
}

module.exports = { KEY_CODES, MODIFIERS, keyCodeForToken, parseKeyboardSteps, encodeKeyboardSteps, encodeKeyboardMessage, createKeyboardSink };
