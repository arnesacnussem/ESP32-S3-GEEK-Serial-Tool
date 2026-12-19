# GEEK Web Console

## Build and serve

The online terminal offers two interchangeable views over the same UART-preview byte stream. **Ghostty** uses the official [`ghostty-web`](https://github.com/coder/ghostty-web) package, pinned at `0.4.0`: the console loads `Ghostty.load(wasmUrl)` and creates `Terminal` plus `FitAddon`. **普通终端** is a lightweight text view that strips ANSI control sequences, applies CR overwrite and LF line breaks, and bounds scrollback; it has no WASM dependency. Both send input through the existing authenticated UART-TX characteristic and create no shell or PTY. The selector is in the terminal panel; switching modes keeps receiving the same preview session and replays the current display buffer.

```sh
cd web
npm ci
npm test
npm run build
```

Vite's single-file build emits `web/dist/index.html`; the JavaScript, CSS, and Ghostty WASM are inlined. Serve that file from an **HTTPS origin** for Android Chrome Web Bluetooth. `file://` is not supported. There is no required application server or cloud API. `web/test/ghostty-smoke.html` is a development-only WASM/input smoke page; it is not part of the production build.

The same build also emits `manifest.webmanifest`, `sw.js`, `favicon.ico`, and `icons/`. Deploy the complete `web/dist/` directory to make the console installable as a PWA. The service worker cache name contains a hash of the built page and PWA assets, so changes to either get a new cache and remove old shell caches during activation. It uses network-first navigation with a cached-shell fallback; the BLE connection still requires the device and a browser that exposes Web Bluetooth. A deployment containing only `index.html` remains a working non-PWA single-file console.

Local production preview: `npx vite preview --host 127.0.0.1 --port 4173 --strictPort`. To run the Ghostty-only smoke page in development, use `npx vite --host 127.0.0.1 --port 4174 --strictPort` and open `/test/ghostty-smoke.html`.

For a controlled connected-console UI check, run `npm run test:terminal-browser`. It uses the real React page, IndexedDB and an in-memory mock `navigator.bluetooth`: it checks that opening/reopening the terminal clears old preview bytes, that the Ghostty/普通终端 selector and plain-terminal input work, and that cached text viewing and `.txt` download use the complete UTF-8 decode. The fixture has no serial/radio connection, cannot alter a real device, stores only test data in the browser, and is excluded from the production entry.

To exercise an optional-characteristic discovery failure, before connecting set `window.__consoleFixture.characteristicErrors['2c7618fc-5c62-48fb-97de-472dbe126801'] = { name: 'Error', code: -2147024874, message: 'WinError 0x80070016' }`. The connection should remain established while the PSRAM panel reports the original error and offers reconnect/forget-device guidance without asserting that firmware lacks the characteristic. Delete that fixture entry, disconnect and reconnect to confirm the error clears and SyncInfo is discovered.

`npm run test:progress-browser` covers the progress surfaces and the rate estimate: at 390 px all four tabs stay on one row, inside the tab list box, with no overlapping triggers and no clipped label, the overview keeps state and baud on one row with no refresh button, the PSRAM occupancy bar keeps the reference track/indicator styling, the UART receive estimate appears once preview bytes flow, and PSRAM synchronization plus Flash download progress render inside their own cards rather than as a top banner.

`npm run test:pwa-browser` checks the production manifest, all icon files, the versioned worker cache, an offline reload, and a standalone copy of `index.html` without the PWA files.

## Progress and UART rate reporting

All byte-moving surfaces use one bar: a 2 px track (`#3a514c`) with an `#bff5c5` indicator, matching the design reference. A bar shows only the fields that are known — completed/total bytes, percentage, per-second rate and remaining time; an unknown total never invents a percentage or ETA.

- **PSRAM buffer occupancy** sits in the device overview (`used / capacity` of encoded payload).
- **PSRAM snapshot synchronization** renders inside the PSRAM capture card.
- **Flash log download** renders inside the Flash log card.
- Writing an already-cached record to a local `.txt` file keeps a compact bar near the top because it belongs to no tab.

The overview and settings panels show a browser-side UART throughput estimate, not a firmware counter. **接收** counts preview bytes the page actually received, so it reads `—` until the online terminal is open; **发送** counts bytes the UART-TX characteristic accepted, so unsent queue input never appears. Both are lower bounds; with no traffic the estimate falls back to 0 B/s after the 3-second window.

## Terminal and GATT scheduling

- BLE authentication remains the existing SC + MITM + Bond policy and the existing single-client authorization gate. The added Settings and SyncInfo characteristics use the same encrypted/MITM permissions.
- The terminal's best-effort preview remains separate from capture. It reports the firmware preview-drop count and sequence gaps and inserts a visible marker; terminal text is not a complete log.
- Preview responses may be raw UART bytes or independent Zstd frames (status `3` in the 15-byte preview header). The browser transparently decodes Zstd frames before handing bytes to the terminal; compression is an optimization only and raw fallback is always valid.
- Firmware keeps a bounded 32 KiB PSRAM preview queue when available. Queue overflow still drops new preview bytes and increments the drop counter; this is backpressure protection, not an unlimited lossless queue.
- Terminal receive display defaults to automatic LF handling: CRLF stays CRLF, a standalone LF gains CR, and standalone CR keeps its cursor-return/overwrite meaning. CR-only line endings can be selected manually; that mode turns CR or CRLF into one displayed newline and therefore changes CR progress displays. CRLF and raw modes preserve the incoming control bytes; LF mode treats standalone LF as a displayed newline. Conversions preserve split 7-bit ANSI escape/control strings and never affect UART TX, PSRAM capture, local records or downloads.
- Terminal input uses the existing fixed 256-byte browser queue and the existing maximum 20-byte BLE UART writes. A reported enqueue is not proof that the remote UART received the bytes.
- GATT operations share one page-side gate, so each write/read/notify handshake runs atomically and then releases it. Connected status/settings poll every 100 ms on a best-effort basis (one in-flight read, overlapping ticks skipped) and are not starved by preview or transfers. Preview polling continues during transfers and therefore inserts its own 15-byte reads between download notifications.

## File and PSRAM transfer/cache rules

- Flash files are identified by device ID, file ID, encoded size, and SHA-256 of the GZC archive. The archive header supplies raw length, block count, raw CRC32 and absolute range; it is read in MTU-sized pieces (4 bytes at ATT MTU 23). The firmware rechecks the encoded file identity before an identity-required stream.
- Flash and PSRAM use bounded Notify windows, cumulative encoded-offset ACK/retry, GZC block headers and CRC32. The browser checks each raw block, runs Zstd WASM only in the browser, and verifies archive EOF, raw length and raw CRC. Device Flash keeps the encoded `.gzc`; IndexedDB stores decoded raw bytes for preview/export.
- IndexedDB persists only contiguous verified raw blocks plus the Flash encoded transport boundary and block count. Resume rechecks local block CRCs and requires the same browser device ID, Flash archive SHA or PSRAM boot/generation identity, and exact raw cursor. A file-ID/fingerprint mismatch cannot reuse another file's cache. Incomplete/corrupt records are not exportable; fresh reads are explicit.
- PSRAM SyncInfo v2 contains boot ID, clear generation, oldest/written absolute raw cursors, encoded payload occupancy, raw/fallback/store-error counters, compression worker state, pause-drop count, memory and active snapshot range/generation, protected by CRC32. After READY and before ACK_START, the page rereads SyncInfo and verifies the active snapshot identity/range. Clear, reboot, ring overwrite, store error, gap, or UART pause-drop changes prevent concatenation. Known gaps are shown and cannot be marked complete.
- Opening the terminal starts an authenticated new preview session, discarding queued preview bytes and skipping bytes already buffered by the UART driver at the boundary while retaining them in PSRAM. This is not a hardware-timestamped FIFO boundary. The browser no longer creates live preview recordings; previously cached records are retained.
- Manual PSRAM sync includes the partially filled UART block at the snapshot boundary. The status page opens a verified snapshot in memory; the logs tab saves a verified copy in IndexedDB.
- Completed Flash/PSRAM records are local cache only; they never silently replace the device list. Export is a separate user action, uses collision-resistant names, and rechecks stored chunk CRCs plus the full SHA-256. Partial, stale, corrupt, and gap records cannot be exported as complete. Local deletion removes only the selected IndexedDB record.
- A complete cache also has a “查看文本” action. It calls the same complete `readTransfer` path, rechecking every chunk CRC, contiguity, expected length and the full SHA-256 before decoding the entire byte sequence as UTF-8. The read-only Monaco viewer has search, line numbers, optional wrapping and conservative log highlighting; tokenization is disabled for lines over 20,000 characters, but the line is not truncated. The “下载” action decodes the verified bytes the same way and writes the resulting text as UTF-8 `.txt`; invalid input bytes become U+FFFD and the cached original bytes remain unchanged. Viewing the whole file can consume substantial browser memory. Run `npm run build && npm run test:monaco-browser` to exercise the production single HTML, its inline worker and viewer offline with mock BLE.
- Device Flash deletion targets only the selected canonical log ID and requires a second confirmation. It does not format LittleFS or delete other files. PSRAM clear is a separate second-confirmed operation; it changes the volatile capture generation and does not touch Flash files or NVS. Settings and destructive operations are rejected while conflicting captures/transfers/saves are in flight.
- Baud changes retain the existing NVS persistence policy and are read back. The user-controllable UART pause and backlight controls are removed; GPIO7 stays on. The save operation still pauses RX as before and increments the per-boot save pause counter when the save is accepted; that counter is not a count of bytes lost.

The browser quota or the per-record cap can stop a transfer. In that case only the verified contiguous prefix remains partial; the page reports the failure and does not label it complete. Clearing browser site data removes the local IndexedDB cache, not the GEEK's Flash logs.

## Validation and deployment boundary

The web host tests validate resume identity, archive/Zstd decode, CRC/EOF, file identity, clear/reboot/gap behavior, and device-setting results. A generated fixture produced by the exact PlatformIO Zstd 1.5.5 sources is decoded by the browser WASM tests. The development-only connected-console fixture now supports a mock GZC download for local browser interaction checks; it is not part of the production entry. Fixture/Chromium runs do not validate real GATT pairing, Android Chrome behavior, device PSRAM, display/PWM, Flash faults, or throughput.

The supported app firmware build is `pio run -e geek`. The existing separate `geek-uart-diag` profile remains independent. Building does not flash or deploy anything; the static site must be deployed by the operator to HTTPS before Android Chrome can use Web Bluetooth.
