# Just Scan v5.3.0 — desktop background agent (Just Scan Control)

The Windows app is now a **background bridge/agent** modeled on the original *Just Scan Control*: sign in once
with the mobile-created account, then it runs silently in the notification area (tray, no taskbar entry) and
types received commands into the active PC application. Clicking the tray icon shows a small dark status box
(**متصل / غير متصل**) with the connection methods and last command.

The barcode scanner web/PWA (`index.html`, `admin.html`) stays in the repository and keeps working as before;
it is **not shipped inside the desktop installer** anymore.

Mobile web app v5.3.0 updates:
- **Remote control touchpad UX** (`js/remote.js`, `index.html`, `bridge/remote.js`, `bridge/mouse-helper.ps1`):
  one-finger drag now moves the PC cursor **relatively** like a laptop touchpad (the cursor moves by the finger
  delta from where it already is instead of jumping to the touch point), and tap/double-tap/two-finger-tap clicks
  are removed. Under the screen there are now two buttons — **كليك شمال** (left click) and **كليك يمين** (right
  click) — that click at the current cursor position. A **scrollbar strip** on the right edge of the screen
  scrolls the PC with the mouse wheel when dragged (wheel actions are sent as `t:'wheel', d:<notches>` and the
  mouse helper emits `MOUSEEVENTF_WHEEL`), and touches outside the strip never scroll. Zoom (buttons and pinch)
  is **centered on the mouse pointer** so the pointer stays in the middle of the view (`zoomOnCursor`), and while
  zoomed, moving the pointer keeps it pinned to the center; two-finger drag still pans the zoomed view.
  **Requires the updated desktop agent (v5.3.0)** for wheel scrolling (older agents ignore `wheel` input).

Mobile web app v5.2.0 updates:
- **Remote control mode** (`js/remote.js`, `bridge/remote.js`): the app stays in its normal layout by default.
  The computer-screen button in the header (beside the **Just Scan** logo) turns remote control mode on/off.
  Only while it is on: the camera becomes a short strip at the top, the live PC screen panel appears directly
  below the scanner, and the screen view resumes automatically when the app returns to the foreground. Turning
  it off sends `on:false`, stops streaming and restores the normal layout. On the PC, Electron's
  `desktopCapturer` grabs the primary screen as JPEG frames while the phone heartbeats on
  `/desktop/<phone>/remote/request`; frames are published on `/desktop/<phone>/screen.json` and viewed over
  Firebase SSE (with polling fallback). Touch gestures (v5.3.0): one-finger drag = touchpad-style relative mouse
  move, two-finger drag = pan when zoomed, pinch = zoom centered on the mouse pointer, right-edge scrollbar =
  mouse wheel, on-screen left/right click buttons. Zoom buttons (+, −, reset) and a zoom badge are in the panel header. The PC drives the mouse
  through a hidden PowerShell/Win32 `SendInput` helper (`bridge/mouse-helper.ps1`) — no native modules.
  **Requires the updated desktop agent (v5.2.0)** — older agents (4.3.0 and below) do not watch the remote subtree.
  **Sharp screen + visible cursor + faster mouse (v5.2.0):** default stream is now 1088px wide at 68% JPEG quality
  (capped at the real screen width, never upscaled) instead of 420px/48%, frame uploads are pipelined (up to 3
  in flight, newest frame wins, older ones dropped by timestamp) instead of waiting for each upload, target FPS
  is 8. Every frame carries the real PC cursor position (`cursor: {u,v}`) and the phone draws a crisp pointer
  overlay that follows the finger instantly while dragging; the PowerShell mouse helper is pre-warmed when the
  agent starts, drag updates are throttled at 20 ms and single-tap click delay is 160 ms instead of 260 ms.
  Mouse input is sent with a single PATCH in flight at a time: drag moves coalesce to the newest position and
  taps are never dropped, so over slow mobile links a click no longer waits behind a backlog of stale moves.
- **Scanner**: the fixed/smart toggle is back next to **تركيز**; smart mode auto-tracks detected barcodes and
  resets the scan box after a successful scan, then resumes tracking. The normal camera frame is 250px high;
  it shrinks to 150px only in remote control mode. Focus button, custom buttons and the keypad (decimal + 4 side
  buttons) stay usable in both layouts.
- **Status + result strip**: moved inside the camera frame as a transparent overlay at its bottom (no separate
  card between the scanner/screen and the buttons). The keypad toggle now sits beside **فواتير المبيعات** and
  **فواتير المشتريات**.
- Keypad: the third side button is now **إرسال** (sends the typed number without Enter), plus a 4th customizable
  side button below it (default **عودة** / `esc`, editable name/command/color in Settings), and a decimal point
  button (`.`) beside `0` on the numeric keypad. Old stored 3-button keypad configurations migrate automatically.
- Camera: floating **تركيز** button inside the camera frame triggers camera refocus (single-shot / continuous
  if supported). The scan box auto-tracks detected barcodes when native `BarcodeDetector` is available and
  otherwise scans the whole camera frame; continuous autofocus is applied on start when supported.
- Self-refresh guard: if GitHub Pages / the Android WebView serves an older cached copy, the page checks the
  latest `APP_VERSION` / `ADMIN_VERSION` in the background and reloads once from the network.
- Settings tabs use the custom inline-SVG chevron instead of text arrows, and labels/version numbers render cleanly in RTL.
- Admin page shows the deployed page version (`5.3.0`) and refreshes stale cached copies the same way.
- Expired-subscription screen now has a **تسجيل الخروج** button.
- Camera automatically pauses into a stable idle state after 60s without activity (or when the page is hidden),
  and resumes with the **تشغيل** button without reopening the app.
- Custom inline-SVG icon set replaces the emoji toolbar icons.
- The keypad toggle beside the invoice buttons (**أرقام / أزرار**) swaps the custom buttons grid with a 9-grid
  numeric keypad (0–9) plus configurable side keys (Enter / حذف / إرسال / عودة, editable in Settings → تخصيص الأزرار).
- Keypad digits only fill the local buffer; nothing is sent until **Enter** is pressed manually.
- Login/signup asks for phone + password only; the local backup section was removed (cloud when online, local when offline).

## 1. Desktop app (Electron)

- `desktop.html` / `desktop.css` / `desktop.js`: compact Arabic RTL control panel (login + tray status popup).
- `main.js` / `preload.js`: tray, frameless popup near the tray icon, single-instance lock, auto-launch with
  Windows, notifications, `electron-updater`, hardened renderer (`contextIsolation: true`, `nodeIntegration: false`,
  `sandbox: true`, CSP `default-src 'self'`, preload exposes only `window.JSControl`).
- **First run**: phone + password login against Firebase `users/<phone>` (online only for this check). The password
  is never stored; only `{phone, name, expiry, loggedInAt}` is kept locally. The account is re-checked in the
  background (deleted/banned → forced logout + login window).
- **After login** the window disappears to the tray and a notification confirms it is running in the background.
  Closing the popup hides it; quitting is done from the tray menu (offline presence is written on logout/quit).
- Settings: `%APPDATA%\Just Scan\agent-settings.json` (`session`, `channels`, `lan`, `bluetooth`, `autoLaunch`).

Connection methods (toggleable in the popup, stored per PC):

| Method | How it works |
| --- | --- |
| إنترنت (Firebase) | PC listens on `/desktop/<phone>/commands.json` via RTDB REST SSE (auto-reconnect) and executes commands; publishes presence at `/desktop/<phone>/status.json` every ~25s. When the phone enables remote viewing it also streams screen frames and listens on `/desktop/<phone>/remote` for input. |
| شبكة محلية (LAN) | Embedded Just Scan Bridge (WebSocket + mDNS `_justscan._tcp`, port `8765`, optional token) using the same `bridge/server.js`. |
| بلوتوث | Paired Bluetooth SPP / serial COM port via optional `serialport` (auto-picks a Bluetooth port when auto-discovery is on; manual COM port dropdown otherwise). Reads newline-delimited messages. |
| اكتشاف تلقائي | Advertises mDNS, scans for other bridges, auto-selects a Bluetooth COM port, and publishes LAN URLs in Firebase so the phone can prefer a direct local link. |

Command execution: `bridge/keyboard.js` keeps one hidden PowerShell helper (`bridge/keyboard-helper.ps1`,
Win32 `SendInput`) alive and streams typed text / key combinations to the foreground window. Wire format is
legacy-compatible: `12345_ent` → text + Enter, `enter` / `f8` / `esc` / `win` / `start` → key tap,
`ctrl+shift+esc` → combo, anything else → literal text (so `A+B` is typed as text).

```bash
npm install          # Node 22+ (serialport is optional)
npm start            # run desktop agent in dev
npm test             # unit + static + bridge + agent + remote tests
npm run pack         # unpacked build -> dist/win-unpacked
npm run dist         # Windows installer -> dist/Just-Scan-Setup-<version>.exe (+ latest.yml)
```

Bridge CLI / discovery (same embedded LAN bridge code):

```bash
npm run bridge -- --port 8765 --serial COM3 --baud 9600
npm run bridge -- --port 8765 --keyboard
npm run discover
```

Bridge protocol (JSON over WebSocket, `ws://<pc-ip>:8765`): `{v:1,type:"input",id,ts,message,token?}`;
replies `{type:"welcome"}`, `{type:"ack",id,ok}`, `{type:"error"}`. `GET /health` returns bridge status.

## 2. Firebase layout used by phone ↔ PC

- `/users/<phone>`: account record created by the mobile app (`name`, `password`, `expiryDate`, `isBanned`).
- `/desktop/<phone>/commands/<key>`: phone posts `{message, ts, id}`; PC processes fresh commands (older than
  ~2 min or duplicates are deleted without executing) and deletes each handled command.
- `/desktop/<phone>/status`: PC presence `{online, lastSeen, version, device, channels, lan:{port,urls}}`.
- `/desktop/<phone>/remote/request`: phone → PC viewer heartbeat `{on, ts, w, fps, q, sid}` (`on:false` stops streaming).
- `/desktop/<phone>/remote/input`: phone → PC mouse input `{sid, seq, t, u, v, ts}`, `t` = `move|left|double|right`,
  `u`/`v` normalized 0..1. The PC applies each `(sid, seq)` once.
- `/desktop/<phone>/screen.json`: PC → phone latest frame `{v, ts, w, h, sw, sh, jpg}` (`jpg` is a JPEG data URL).
- `/desktop/<phone>/remoteStatus.json`: PC → phone viewer status `{active, ts, version, reason, w, fps, q, lastFrame, error}`.

## 3. Mobile web app transports (`js/transport.js`)

Settings → **النقل والاتصال**:

- **LAN**: one or more `ws://ip:8765` bridges (manual or auto-discovered); auto-reconnect with backoff; fan-out.
- **Serial**: Web Serial port picker (USB or paired Bluetooth SPP COM port) writes text + CR — no internet.
- **Bluetooth BLE**: Web Bluetooth UART (Nordic UART service `6e400001-…`, TX `6e400002-…`).
- **Internet (Firebase)**: default cloud channel — posts commands to the PC agent's queue; on the phone,
  auto-discovery also falls back to the PC presence record to find LAN URLs.
- **Legacy ntfy**: `ntfy.sh/voltir_<phone>` kept as a last-resort fallback (`channels.ntfy`).
- Priority: LAN → Serial → Bluetooth BLE → Firebase → ntfy → local queue (flushed as soon as a transport connects
  or the device is back online; `flushViaNtfy` tries Firebase first, then ntfy).

## 4. Local offline invoice storage (web/PWA)

- `js/storage.js`: IndexedDB (`justscan_<profile>`) + synchronous `localStorage` mirror with migration of legacy
  keys (`v_slots`, `v_pro_slots`, `userButtons`, ...). Invoices save locally first; cloud sync goes through a
  persistent outbox (`JSStore.queueRequest` / `flushOutbox`, coalesced per URL, retried on reconnect).
- No backup section: invoices are saved to the cloud when online and kept locally on the device when offline
  (the outbox retries automatically; `JSStore.exportBackup` / `importBackup` remain internal storage APIs).
- Multi-user: no baked-in account, no device lock; salted SHA-256 offline credential cache (no plaintext
  password); data namespaced per account (`js.<phone>.*`); logout clears only the session.

## 5. Updates & release

- Desktop: `electron-updater` (GitHub Releases `VOLTIR-HEMA/scanner`), downloads in background and installs on
  restart (button appears in the tray popup when ready); check runs shortly after startup.
- Web/Android: checks the latest GitHub release and opens the releases page for manual update.
- CI: `.github/workflows/build-desktop.yml` runs tests and builds the installer; pushing a tag publishes the
  installer + `latest.yml` to GitHub Releases.
- Release flow: bump `version` in `package.json` (and `package-lock.json`), `APP_VERSION` in `index.html` and
  `VERSION` in `bridge/server.js`, commit, then `git tag v5.3.0 && git push origin v5.3.0`.
- Installer is currently unsigned (SmartScreen warning). Add a code-signing certificate (`CSC_LINK` /
  `CSC_KEY_PASSWORD` secrets) for production.
- `serialport` is an optional dependency; without it Bluetooth COM is reported as unavailable in the popup and
  everything else keeps working. The legacy bridge CLI keyboard sink still needs `@nut-tree-fork/nut-js`; the
  desktop agent has its own built-in SendInput helper (no extra package).
- LAN bridge default port `8765` (override with `JUSTSCAN_BRIDGE_PORT`; auto-tries next 9 ports). Firebase root can
  be overridden with `JUSTSCAN_FIREBASE_ROOT`.
