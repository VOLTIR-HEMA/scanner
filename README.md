# Just Scan Pro v4.1.0 — Offline Edition

Barcode scanner + invoices app (Arabic RTL) with a native Electron desktop app, offline-first local storage,
multi-transport remote control (LAN / Serial / Bluetooth BLE) and optional cloud fallback.

The web app (`index.html`, `admin.html`) still works on GitHub Pages / Android as before.

## 1. Native desktop app (Electron)

- `main.js` / `preload.js`: hardened native shell (`contextIsolation: true`, `nodeIntegration: false`).
- **Embedded LAN bridge**: the desktop app itself is a Just Scan Bridge (WebSocket + mDNS) on port `8765`.
- Offline UI: `html5-qrcode` and `SweetAlert2` are vendored in `vendor/` (no CDN scripts).
- Per-user data: Electron stores app data in the current Windows user profile (`%APPDATA%\Just Scan`).
- Installer: NSIS, **per-user by default** (`perMachine: false`, optional custom path), no admin/dev account baked in.

```bash
npm install          # Node 22+
npm start            # run desktop app in dev
npm test             # unit + static + bridge protocol tests (21 tests)
npm run pack         # unpacked build -> dist/win-unpacked
npm run dist         # Windows installer -> dist/Just-Scan-Setup-<version>.exe (+ latest.yml)
```

Bridge CLI / discovery (same code as embedded bridge):

```bash
npm run bridge -- --port 8765 --serial COM3 --baud 9600        # serial/COM wedge output (serialport optional dep)
npm run bridge -- --port 8765 --keyboard                        # keyboard injection (needs: npm i @nut-tree-fork/nut-js)
npm run discover                                                # find bridges via mDNS (_justscan._tcp)
```

Bridge protocol (JSON over WebSocket, `ws://<pc-ip>:8765`): `{v:1,type:"input",id,ts,message,token?}`;
replies `{type:"welcome"}`, `{type:"ack",id,ok}`, `{type:"error"}`. `GET /health` returns bridge status.
Messages keep the legacy wire format: `"<code>_ent"` (text + Enter), `"enter"`, `"f8"`, `"esc"`, ... Many
scanner clients can be connected at the same time. Optional shared token: `JUSTSCAN_TOKEN` / `--token`.

## 2. Local offline invoice storage

- `js/storage.js`: IndexedDB (`justscan_<profile>`) + synchronous `localStorage` mirror (offline boot) with
  automatic migration of legacy keys (`v_slots`, `v_pro_slots`, `userButtons`, ...).
- Invoices are always saved locally first; cloud sync (Firebase) goes through a persistent **outbox**
  (`JSStore.queueRequest` / `flushOutbox`, coalesced per URL, retried on reconnect, 4xx dropped).
  Sync never overwrites newer local invoices with an older cloud copy.
- Backup: Settings → **النسخ الاحتياطي المحلي** → export/import JSON (`JSStore.exportBackup/importBackup`).
  Desktop uses native save/open dialogs; browser uses file download/upload.

## 3. Multi-transport barcode & remote control (offline-first)

Settings → **النقل والاتصال** (`js/transport.js`):

- **LAN**: add one or more `ws://ip:8765` bridges (or auto-discover via mDNS on desktop); auto-reconnect with
  exponential backoff; messages fan out to all connected bridges.
- **Serial**: Web Serial port picker (USB or paired Bluetooth SPP COM port) writes text + CR — no internet.
- **Bluetooth BLE**: Web Bluetooth UART (default Nordic UART service `6e400001-…`, TX `6e400002-…`).
- **Cloud fallback**: legacy `ntfy.sh/voltir_<phone>` only when no local transport is connected and online.
- Priority: LAN → Serial → Bluetooth → ntfy → local queue (flushed automatically when a transport connects
  or the device comes back online).

## 4. Multi-user / session fixes

- Removed baked-in `users.json` developer account.
- Removed the 2-device `activeSessions` limit, increment/decrement calls and `beforeunload` hook.
- Login works offline for accounts previously signed in on that device (salted SHA-256 credential cache; no
  plaintext password stored). Signup still needs internet once.
- Data is namespaced per account (`js.<phone>.*`), so multiple users can share one PC without seeing each
  other's invoices; logout only clears the session, not the account's local invoices.
- Admin page (`admin.html`) shows no device-limit controls anymore.

## 5. Updates

- In-app: Settings → **التحديثات** (auto-check at startup + manual check).
- Desktop: `electron-updater` (GitHub Releases `VOLTIR-HEMA/scanner`), downloads in background and installs on
  restart (button appears when ready). Configured in `package.json > build.publish`.
- Web/Android: checks the latest GitHub release and opens the releases page for manual update.
- CI: `ci/build-desktop.yml` runs tests and builds the installer (copy it to `.github/workflows/build-desktop.yml` — pushing workflow files requires a token with the `workflow` scope); pushing a tag `v4.1.0`
  publishes the installer + `latest.yml` to GitHub Releases.

## Manual steps / notes

- Release flow: bump `version` in `package.json` **and** `APP_VERSION` in `index.html` (+ `VERSION` in
  `bridge/server.js`), commit, then `git tag v4.1.0 && git push origin v4.1.0`.
- Installer is currently unsigned (SmartScreen warning). Add a code-signing certificate (`CSC_LINK` /
  `CSC_KEY_PASSWORD` secrets) for production.
- `serialport` is an optional dependency; if it is not installed the bridge falls back to the keyboard sink/log.
- Keyboard injection sink requires `npm i @nut-tree-fork/nut-js` (not bundled).
- Desktop app starts its bridge on port `8765` (override with `JUSTSCAN_BRIDGE_PORT`; auto-tries next 9 ports).
