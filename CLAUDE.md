# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

EasyTunnel is an Electron desktop app (macOS, Linux, Windows) that manages SSH local port forwards so developers can reach DBs/services (e.g. CINECA Oracle CMAN hosts) that are only reachable from Test/Prod servers. UI text, log messages, error messages and docs are in **Italian** — keep new user-facing strings in Italian.

## Commands

```bash
npm install
npm start                 # run the app (electron .)
npm run dev               # run with detached DevTools (--dev flag)
npm run check             # node --check on every main/preload/renderer source file
npm test                  # end-to-end smoke test of the tunnel engine (scripts/smoke-test.js)
npm run icons             # regenerate assets/*.png (pure-Node rasterizer, no deps)
npm run dist:linux        # local build → dist/EasyTunnel.AppImage + dist/EasyTunnel.deb
```

- There is no unit-test framework and no linter. `npm test` is a single script that runs sequential scenarios against a real in-process ssh2 `Server` + TCP echo "DB": data through the tunnel, auto-reconnect, port-in-use, disconnect, failover across fallback destinations, host-key change. It loads `tunnelManager.js` with a fake store and asserts it never requires `electron`. To exercise one scenario, edit/comment the steps in `main()`.
- `EASYTUNNEL_DATA_DIR=<dir>` makes the app use a separate userData folder (it is set before `requestSingleInstanceLock`, so a test instance can run alongside the user's real one). Combined with `--remote-debugging-port=<port>` this allows driving the UI via CDP (`window.api.*` is available in the page).
- `.AppImage` on recent Ubuntu needs `libfuse2t64`; otherwise run it with `--appimage-extract-and-run`.

## Releasing

Releases are built by GitHub Actions (`.github/workflows/release.yml`) on a pushed `v*` tag: matrix build on ubuntu/windows/macos with `electron-builder --publish never`, then a final job runs `gh release create` with all artifacts and `.github/release-notes.md` (`{{VERSION}}` is substituted). The workflow fails if the tag differs from `package.json` version.

```bash
npm version patch && git push --follow-tags
```

- Remote `origin` is GitHub (`marco-broccio/easytunnel`, public — required for unauthenticated auto-updates). A legacy `bitbucket` remote may still exist.
- Artifact names are version-less on purpose (`EasyTunnel-Setup.exe`, `EasyTunnel-mac.dmg`, `EasyTunnel.AppImage`, `EasyTunnel.deb`) so `releases/latest/download/<name>` links in README/release notes stay stable. If you rename artifacts, update `package.json > build`, the workflow `upload-artifact` paths, README and release notes together.
- No code-signing certificates exist: macOS uses ad-hoc signing (`identity: "-"`, `hardenedRuntime: false`) as a universal build; Windows is an unsigned per-user one-click NSIS installer.
- `npmRebuild: false` and the `files` globs exclude ssh2's optional native modules (`cpu-features`, `sshcrypto.node`); ssh2 falls back to pure JS. Keep it that way — native binaries break the macOS universal merge and Electron ABI.

## Architecture

Main process (`src/main/`, CommonJS) owns everything privileged; the renderer is a sandboxed, no-build vanilla JS UI that talks only through `window.api` (`src/preload.js`, `contextBridge`). Adding a feature that crosses the boundary means touching three places: an `ipcMain.handle` in `main.js`, a method in `preload.js`, and its use in `renderer/app.js`. Main→renderer push events must be whitelisted in `EVENTS` in `preload.js` (`tunnel:state`, `tunnel:log`, `toast`, `navigate`, `update:state`).

- **`tunnelManager.js`** — the engine, independent of Electron (testable in plain Node). `TunnelManager` holds one `Tunnel` per config id. Each `Tunnel` = one ssh2 `Client` (optionally via a jump host: jump client `forwardOut` → `sock` for the target client) + one local `net.Server`; each accepted socket opens a `forwardOut` channel.
  - Status machine: `disconnected → connecting → connected`, on drop `reconnecting` (exponential backoff 1s→30s, limited by `maxReconnectAttempts`), `error` when not retryable. Fatal (no retry): auth failures, key/passphrase problems, host-key mismatch, `EADDRINUSE/EACCES/EADDRNOTAVAIL` on the local port.
  - A generation counter (`this.gen`, bumped by `_teardown`) invalidates stale async callbacks — any new async path must check `gen !== this.gen`.
  - Failover: `destinations(cfg)` = primary `remoteHost/remotePort` + `fallbacks[]`. Per incoming connection `_openDestination` tries the last working index (`activeDest`) then the others, waiting `FAILOVER_TIMEOUT` (4s) per candidate and the full `FORWARD_TIMEOUT` (10s) only for the last one — it must stay below typical client connect timeouts (Oracle 10s). `activeDest` survives reconnections (reset only by `configChanged`); while a backup is in use `_schedulePrimaryCheck` probes the primary every `PRIMARY_RETRY_MS` (overridable via `manager.primaryRetryMs`, used by the smoke test) and switches back. Emits `failover`.
  - Host keys are trust-on-first-use via `verifyHost` (stored in config `knownHosts`, keyed `host:port`).
  - `humanize()` maps low-level errors to Italian messages; extend it rather than surfacing raw ssh2 errors.
- **`store.js`** — `config.json` (settings, tunnels, knownHosts) and `secrets.json` in userData, atomic writes. `sanitizeTunnel()` is the single validation point for tunnel configs (UI save, import, duplicate). Secrets (`password`, `passphrase`, `jumpPassword`, `jumpPassphrase`) are encrypted with `safeStorage` and never sent to the renderer — the UI gets only `secretFlags`. `setSecrets` patch semantics: non-empty string = set, `null` = delete, missing/empty = keep. New settings need a default in `DEFAULT_SETTINGS` (merged with `deepMerge`, which ignores unknown keys).
- **`main.js`** — app lifecycle, single-instance lock, window (close-to-tray), IPC handlers, and the mapping of tunnel status transitions to notifications (`onStatus`). `notify()` always sends an in-app `toast` and only shows a native notification when the window is not focused.
- **`tray.js`** — tray icon whose color reflects aggregate state (`assets/tray-{idle,active,warn,error}.png`) and a per-tunnel checkbox menu; re-rendered (debounced) on every status change.
- **`autostart.js`** — launch at login: Electron login items on macOS/Windows, XDG `.desktop` in `~/.config/autostart` on Linux. Launch-at-login starts with `--hidden`.
- **`updater.js`** — electron-updater against GitHub Releases. In-place install on Windows, Linux AppImage (`process.env.APPIMAGE`) and `.deb` (detected via `resources/package-type`; electron-updater's DebUpdater runs `dpkg -i` through pkexec, so it is never auto-installed on quit — only on the explicit "Riavvia e aggiorna"). macOS (ad-hoc signed, Squirrel.Mac rejects it) just announces the version and opens the releases page. Disabled when `!app.isPackaged`.
- **Renderer (`src/renderer/`)** — `index.html` + `styles.css` (theme tokens on `:root` / `[data-theme=light]`, theme follows `nativeTheme` via `prefers-color-scheme`) + `icons.js` (inline SVG set, `icon(name)`) + `app.js` (single IIFE: global `state`, string-template rendering, event delegation on `data-action` / `data-k` attributes). The tunnel editor works on `editor.draft` with dotted-path keys (`data-k="jump.host"`, `fallbacks.0.port`). Live stats come from polling `api.states()` every second; structural re-renders happen on `tunnel:state` events. CSP forbids remote resources and inline scripts.
