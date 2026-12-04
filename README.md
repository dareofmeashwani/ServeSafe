# ServeSafe Browser

A privacy-first desktop browser built with Electron, React, and Vite. Everything you do stays on your machine.

## Features

- **App lock** — system authentication (Touch ID / password) on launch and after idle, with a 3-strike data wipe.
- **Encrypted local storage** — history, bookmarks, and settings in a single AES-256-GCM file; the key lives in the OS keychain and is bound to this app.
- **Nothing on disk while browsing** — cookies, cache, and site storage are held in memory only and cleared on exit.
- **Encrypted DNS (DoH)** — queries go over HTTPS to a resolver you choose (Cloudflare / Quad9 / Google / custom), never to the local network.
- **Anti-fingerprinting** — per-site, per-session randomization of canvas, audio, and WebGL; rotated User-Agent; stripped Client Hints; WebGPU and high-resolution timers neutralized.
- **Blocking** — ads, trackers, cryptominers, and bounce/redirect trackers.
- **Zero telemetry** — all of Chromium's background phone-home traffic is disabled.
- **Configurable hardening** — HTTPS-only mode, minimum TLS version, and an optional SOCKS5/HTTP proxy (e.g. Tor), all from the Privacy panel.

## Getting started

Requires **Node.js 20.19+**. On macOS, the app lock uses Touch ID (macOS 10.15+).

```bash
npm install
npm run dev      # Vite dev server + Electron
npm run build    # production build via electron-builder
```

> In development (unsigned build), the app lock bypasses authentication on non-macOS platforms. On macOS it is fully active.

## Configuration

Open the **Privacy panel** in the app to toggle protections, choose a DNS resolver, set the TLS floor, and enable a proxy. Settings apply live.

## Security

See [`SECURITY.md`](SECURITY.md) for the threat model, known residual risks, and how to report a vulnerability.

## Project layout

```
electron/   main process — windows, tabs, IPC, sessions, request filtering, DoH, privacy
src/        renderer — React UI (browser chrome, panels, lock screen)
```

## License

MIT
